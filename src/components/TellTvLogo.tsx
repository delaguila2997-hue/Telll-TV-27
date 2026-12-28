export const TELLTV_LOGO_SRC = '/assets/telltv-logo-transparent.png';
export const TELLTV_LOGO_LIGHT_SRC = '/assets/telltv-logo-light-transparent.png';

interface TellTvLogoProps {
  size?: 'sm' | 'md' | 'lg';
  variant?: 'dark' | 'light';
}

export function TellTvLogo({ size = 'md', variant = 'dark' }: TellTvLogoProps) {
  const heightClass = size === 'lg' ? 'h-16 sm:h-20' : size === 'sm' ? 'h-7 sm:h-8' : 'h-10 sm:h-11';
  const src = variant === 'light' ? TELLTV_LOGO_LIGHT_SRC : TELLTV_LOGO_SRC;

  return (
    <div className="inline-flex items-center select-none bg-transparent">
      <img
        src={src}
        alt="TELL TV"
        draggable={false}
        className={`${heightClass} w-auto object-contain select-none bg-transparent`}
      />
    </div>
  );
}
