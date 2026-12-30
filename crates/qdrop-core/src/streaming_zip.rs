//! 纯 Rust 异步流式 ZIP32/ZIP64 打包器（Store 模式 + Data Descriptor）。
//!
//! 设计取舍与特点：
//! - 采用 Store（无压缩，method 0）：局域网高带宽下 CPU 压缩易成瓶颈，且媒体/安装包多已压缩，可跑满传输速率；
//! - 绝不在磁盘生成整包临时文件，也不将整文件读入内存（256 KB 复用缓冲单遍流式读取并实时计算 CRC-32）；
//! - 配合 Data Descriptor（bit 3）将实际 CRC/长度后置，避免写 Local File Header 前二次扫描文件；
//! - 完整支持 UTF-8 文件名（bit 11）与 ZIP64 大文件/大归档（EOCD64 + Locator）。

#[cfg(test)]
use std::path::Path;

use crc32fast::Hasher;
use tokio::io::{AsyncReadExt, AsyncWrite, AsyncWriteExt};

const CHUNK_SIZE: usize = 256 * 1024;
const LOCAL_FILE_HEADER_SIG: u32 = 0x0403_4b50;
const DATA_DESCRIPTOR_SIG: u32 = 0x0807_4b50;
const CENTRAL_DIR_HEADER_SIG: u32 = 0x0201_4b50;
const EOCD_SIG: u32 = 0x0605_4b50;
const ZIP64_EOCD_SIG: u32 = 0x0606_4b50;
const ZIP64_EOCD_LOCATOR_SIG: u32 = 0x0706_4b50;
const ZIP64_EXTRA_ID: u16 = 0x0001;

/// General purpose bit flag: bit 3 (data descriptor，允许流式写入完数据后再回填 CRC/size) | bit 11 (UTF-8 filename)。
const GP_FLAGS: u16 = (1 << 3) | (1 << 11);
/// 距离 u32::MAX 的 64 MB 安全余量：由于流式写出 LFH 后无法再变更字段宽度，
/// 接近或超过 4 GB 的条目提前启用 ZIP64，防止流式读取期间跨界导致 Data Descriptor 错位。
const ZIP64_ENTRY_THRESHOLD: u64 = (u32::MAX as u64).saturating_sub(64 * 1024 * 1024);

/// 一个待打包的流式条目。
#[derive(Debug, Clone)]
pub struct ZipSourceEntry {
    pub entry_name: String,
    pub local_path: std::path::PathBuf,
}

struct CentralDirRecord {
    name_bytes: Vec<u8>,
    crc32: u32,
    size: u64,
    local_header_offset: u64,
    entry_is_zip64: bool,
}

/// 将若干本地文件流式写入 `writer` 生成标准 ZIP 归档。
pub async fn stream_zip_to_writer<W: AsyncWrite + Unpin>(
    mut writer: W,
    entries: Vec<ZipSourceEntry>,
) -> std::io::Result<()> {
    let mut offset: u64 = 0;
    let mut cd_records: Vec<CentralDirRecord> = Vec::with_capacity(entries.len());

    let (dos_time, dos_date) = current_dos_datetime();
    let mut buf = vec![0u8; CHUNK_SIZE];

    for entry in entries {
        let mut file = match tokio::fs::File::open(&entry.local_path).await {
            Ok(f) => f,
            Err(err) => {
                tracing::warn!(
                    "跳过无法打开的打包文件 {:?}: {}",
                    entry.local_path,
                    err
                );
                continue;
            }
        };

        let meta_size_opt = file.metadata().await.ok().map(|m| m.len());
        let meta_size = meta_size_opt.unwrap_or(0);
        // 元数据读取失败或条目大小接近/超过 u32::MAX 时保守启用 ZIP64，
        // 确保 LFH / Data Descriptor / CDH 的 ZIP64 标记严格一致。
        let entry_is_zip64 = match meta_size_opt {
            None => true,
            Some(sz) => sz >= ZIP64_ENTRY_THRESHOLD,
        };
        let version_needed: u16 = if entry_is_zip64 { 45 } else { 20 };

        let name_bytes = entry.entry_name.into_bytes();
        let local_header_offset = offset;

        let mut lfh_extra = Vec::new();
        if entry_is_zip64 {
            lfh_extra.extend_from_slice(&ZIP64_EXTRA_ID.to_le_bytes());
            lfh_extra.extend_from_slice(&16u16.to_le_bytes());
            lfh_extra.extend_from_slice(&meta_size.to_le_bytes()); // uncompressed size
            lfh_extra.extend_from_slice(&meta_size.to_le_bytes()); // compressed size
        }

        let lfh_size32: u32 = if entry_is_zip64 { u32::MAX } else { 0 };

        // 写 Local File Header（实际 size/crc 在 data descriptor 中给出）
        let mut lfh = Vec::with_capacity(30 + name_bytes.len() + lfh_extra.len());
        lfh.extend_from_slice(&LOCAL_FILE_HEADER_SIG.to_le_bytes());
        lfh.extend_from_slice(&version_needed.to_le_bytes());
        lfh.extend_from_slice(&GP_FLAGS.to_le_bytes());
        lfh.extend_from_slice(&0u16.to_le_bytes()); // Store
        lfh.extend_from_slice(&dos_time.to_le_bytes());
        lfh.extend_from_slice(&dos_date.to_le_bytes());
        lfh.extend_from_slice(&0u32.to_le_bytes()); // crc32
        lfh.extend_from_slice(&lfh_size32.to_le_bytes()); // compressed size
        lfh.extend_from_slice(&lfh_size32.to_le_bytes()); // uncompressed size
        lfh.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
        lfh.extend_from_slice(&(lfh_extra.len() as u16).to_le_bytes());
        lfh.extend_from_slice(&name_bytes);
        lfh.extend_from_slice(&lfh_extra);

        writer.write_all(&lfh).await?;
        offset += lfh.len() as u64;

        // 256 KB 复用缓冲流式拷贝 + CRC-32 计算
        let mut hasher = Hasher::new();
        let mut written: u64 = 0;
        loop {
            let n = file.read(&mut buf).await?;
            if n == 0 {
                break;
            }
            let next_written = written.saturating_add(n as u64);
            // 防御：非 ZIP64 LFH 的条目若在流式读取期间增长跨过 u32::MAX，立即终止避免产出错位流
            if !entry_is_zip64 && next_written >= u32::MAX as u64 {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    "文件在流式打包期间增长超过 ZIP32 上限（4GB），已中止以防止归档损坏",
                ));
            }
            hasher.update(&buf[..n]);
            writer.write_all(&buf[..n]).await?;
            written = next_written;
        }
        let crc = hasher.finalize();
        offset += written;

        // 写 Data Descriptor：宽度必须严格与 LFH 的 entry_is_zip64 一致（ZIP64 为 24B，ZIP32 为 16B），
        // 否则解压端按 bit 3 解析时会出现字节边界错位。
        let dd_is_zip64 = entry_is_zip64;
        if dd_is_zip64 {
            let mut dd = Vec::with_capacity(24);
            dd.extend_from_slice(&DATA_DESCRIPTOR_SIG.to_le_bytes());
            dd.extend_from_slice(&crc.to_le_bytes());
            dd.extend_from_slice(&written.to_le_bytes());
            dd.extend_from_slice(&written.to_le_bytes());
            writer.write_all(&dd).await?;
            offset += dd.len() as u64;
        } else {
            let mut dd = Vec::with_capacity(16);
            dd.extend_from_slice(&DATA_DESCRIPTOR_SIG.to_le_bytes());
            dd.extend_from_slice(&crc.to_le_bytes());
            dd.extend_from_slice(&(written as u32).to_le_bytes());
            dd.extend_from_slice(&(written as u32).to_le_bytes());
            writer.write_all(&dd).await?;
            offset += dd.len() as u64;
        }

        cd_records.push(CentralDirRecord {
            name_bytes,
            crc32: crc,
            size: written,
            local_header_offset,
            entry_is_zip64,
        });
    }

    // 写 Central Directory
    let cd_start = offset;
    let mut cd_size: u64 = 0;

    for rec in &cd_records {
        let need_zip64_size = rec.entry_is_zip64 || rec.size >= u32::MAX as u64;
        let need_zip64_offset = rec.local_header_offset >= u32::MAX as u64;
        let need_zip64 = need_zip64_size || need_zip64_offset;

        let mut extra = Vec::new();
        if need_zip64 {
            let mut payload = Vec::new();
            if need_zip64_size {
                payload.extend_from_slice(&rec.size.to_le_bytes());
                payload.extend_from_slice(&rec.size.to_le_bytes());
            }
            if need_zip64_offset {
                payload.extend_from_slice(&rec.local_header_offset.to_le_bytes());
            }
            extra.extend_from_slice(&ZIP64_EXTRA_ID.to_le_bytes());
            extra.extend_from_slice(&(payload.len() as u16).to_le_bytes());
            extra.extend_from_slice(&payload);
        }

        let version_needed: u16 = if need_zip64 { 45 } else { 20 };
        let size32: u32 = if need_zip64_size {
            u32::MAX
        } else {
            rec.size as u32
        };
        let off32: u32 = if need_zip64_offset {
            u32::MAX
        } else {
            rec.local_header_offset as u32
        };

        let mut cdh = Vec::with_capacity(46 + rec.name_bytes.len() + extra.len());
        cdh.extend_from_slice(&CENTRAL_DIR_HEADER_SIG.to_le_bytes());
        cdh.extend_from_slice(&version_needed.to_le_bytes()); // version made by
        cdh.extend_from_slice(&version_needed.to_le_bytes()); // version needed
        cdh.extend_from_slice(&GP_FLAGS.to_le_bytes());
        cdh.extend_from_slice(&0u16.to_le_bytes()); // Store
        cdh.extend_from_slice(&dos_time.to_le_bytes());
        cdh.extend_from_slice(&dos_date.to_le_bytes());
        cdh.extend_from_slice(&rec.crc32.to_le_bytes());
        cdh.extend_from_slice(&size32.to_le_bytes());
        cdh.extend_from_slice(&size32.to_le_bytes());
        cdh.extend_from_slice(&(rec.name_bytes.len() as u16).to_le_bytes());
        cdh.extend_from_slice(&(extra.len() as u16).to_le_bytes());
        cdh.extend_from_slice(&0u16.to_le_bytes()); // comment len
        cdh.extend_from_slice(&0u16.to_le_bytes()); // disk number
        cdh.extend_from_slice(&0u16.to_le_bytes()); // internal attr
        cdh.extend_from_slice(&0u32.to_le_bytes()); // external attr
        cdh.extend_from_slice(&off32.to_le_bytes());
        cdh.extend_from_slice(&rec.name_bytes);
        cdh.extend_from_slice(&extra);

        writer.write_all(&cdh).await?;
        cd_size += cdh.len() as u64;
    }

    let entry_count = cd_records.len() as u64;
    // 任一维度达到 ZIP32 上限（条目数 >= 65535、CD 大小 >= 4GB、CD 起始偏移 >= 4GB）时，
    // 必须按 ZIP64 规范依次写入 EOCD64 -> ZIP64 EOCD Locator -> 钳位后的兼容 EOCD32。
    let need_zip64_eocd = entry_count >= u16::MAX as u64
        || cd_size >= u32::MAX as u64
        || cd_start >= u32::MAX as u64;

    if need_zip64_eocd {
        let zip64_eocd_offset = cd_start + cd_size;
        let mut z64 = Vec::with_capacity(56);
        z64.extend_from_slice(&ZIP64_EOCD_SIG.to_le_bytes());
        z64.extend_from_slice(&44u64.to_le_bytes()); // size of remaining record
        z64.extend_from_slice(&45u16.to_le_bytes()); // version made by
        z64.extend_from_slice(&45u16.to_le_bytes()); // version needed
        z64.extend_from_slice(&0u32.to_le_bytes()); // disk
        z64.extend_from_slice(&0u32.to_le_bytes()); // cd disk
        z64.extend_from_slice(&entry_count.to_le_bytes());
        z64.extend_from_slice(&entry_count.to_le_bytes());
        z64.extend_from_slice(&cd_size.to_le_bytes());
        z64.extend_from_slice(&cd_start.to_le_bytes());
        writer.write_all(&z64).await?;

        let mut loc = Vec::with_capacity(20);
        loc.extend_from_slice(&ZIP64_EOCD_LOCATOR_SIG.to_le_bytes());
        loc.extend_from_slice(&0u32.to_le_bytes());
        loc.extend_from_slice(&zip64_eocd_offset.to_le_bytes());
        loc.extend_from_slice(&1u32.to_le_bytes());
        writer.write_all(&loc).await?;
    }

    let count16 = entry_count.min(u16::MAX as u64) as u16;
    let cd_size32 = cd_size.min(u32::MAX as u64) as u32;
    let cd_start32 = cd_start.min(u32::MAX as u64) as u32;

    let mut eocd = Vec::with_capacity(22);
    eocd.extend_from_slice(&EOCD_SIG.to_le_bytes());
    eocd.extend_from_slice(&0u16.to_le_bytes());
    eocd.extend_from_slice(&0u16.to_le_bytes());
    eocd.extend_from_slice(&count16.to_le_bytes());
    eocd.extend_from_slice(&count16.to_le_bytes());
    eocd.extend_from_slice(&cd_size32.to_le_bytes());
    eocd.extend_from_slice(&cd_start32.to_le_bytes());
    eocd.extend_from_slice(&0u16.to_le_bytes());
    writer.write_all(&eocd).await?;
    writer.flush().await?;
    Ok(())
}

/// 便捷工具：将条目流式写入内存（仅供单元测试使用）。
#[cfg(test)]
pub async fn stream_zip_check_path(path: &Path) -> bool {
    path.exists()
}

fn current_dos_datetime() -> (u16, u16) {
    use chrono::{Datelike, Timelike};
    let now = chrono::Local::now();
    let year = now.year().clamp(1980, 2107) as u16 - 1980;
    let month = now.month() as u16;
    let day = now.day() as u16;
    let hour = now.hour() as u16;
    let minute = now.minute() as u16;
    let second = (now.second() / 2) as u16;
    let dos_time = (hour << 11) | (minute << 5) | second;
    let dos_date = (year << 9) | (month << 5) | day;
    (dos_time, dos_date)
}
