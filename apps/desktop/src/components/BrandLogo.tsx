interface BrandLogoProps {
  size?: number;
  className?: string;
}

export function BrandLogo({ size = 24, className = '' }: BrandLogoProps) {
  return (
    <img
      src="/qdrop-icon.png"
      width={size}
      height={size}
      alt=""
      draggable={false}
      aria-hidden="true"
      className={`select-none object-contain ${className}`.trim()}
    />
  );
}
