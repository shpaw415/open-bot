import type { SVGProps } from "react"

/**
 * Vector open-bot brand mark matching `logo/open-bot-icon-{dark,light}.svg`.
 * Uses CSS tokens (`--ob-logo-body`, `--ob-logo-eyes`) so dark and light
 * themes stay crisp at every DPI without relying on a cached raster asset.
 */
export function OpenBotMark({
  size = 56,
  className,
  ...props
}: Omit<SVGProps<SVGSVGElement>, "width" | "height"> & {
  size?: number
}) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="84 80 360 360"
      width={size}
      height={size}
      aria-hidden="true"
      focusable="false"
      className={className}
      {...props}
    >
      <g fill="var(--ob-logo-body, #3565d4)">
        <path d="M220 120H307C373 120 426 173 426 239V267Q426 297 414 322Q412 328 406 326L340 306C329 302 319 311 322 323L335 371Q336 375 331 378Q319 386 302 386H214C152 386 101 335 101 273V239C101 173 154 120 220 120Z" />
        <path
          fill="#181b22"
          d="M222 161H305C349 161 384 196 384 240V268Q384 295 369 315L340 306C329 302 319 311 322 323L325.4 335.6Q318 345 300 345H217C176 345 143 312 143 271V240C143 196 178 161 222 161Z"
        />
        <g fill="var(--ob-logo-eyes, #5d8cff)">
          <rect x="200" y="207" width="36" height="70" rx="18" />
          <rect x="292" y="207" width="36" height="70" rx="18" />
        </g>
        <path d="M331 321Q329 311 339 314L409 335C415 337 416 345 410 348L394 355L420 380Q424 385 419 390L410 399Q405 403 400 399L372 371L359 385C355 390 348 388 347 382Z" />
      </g>
    </svg>
  )
}
