import { createUniqueId, type ComponentProps } from "solid-js"

export function Wordmark(
  props: Pick<ComponentProps<"svg">, "class"> & { fade?: boolean; muted?: boolean; outline?: boolean },
) {
  const mask = createUniqueId()
  const maskGradient = createUniqueId()

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 720 129"
      fill="none"
      classList={{
        [props.class ?? ""]: !!props.class,
        "overflow-visible [&_path]:[vector-effect:non-scaling-stroke]": props.outline,
      }}
    >
      <g opacity={props.muted === false ? 1 : 0.6} class="[[data-color-scheme=dark]_&]:opacity-100">
        <g mask={props.fade === false ? undefined : `url(#${mask})`}>
          <g
            opacity={props.muted === false ? 1 : 0.16 * 0.7}
            fill={props.outline ? "none" : "currentColor"}
            stroke={props.outline ? "currentColor" : undefined}
            stroke-width={props.outline ? 1 : undefined}
          >
            <path
              pathLength={props.outline ? 1 : undefined}
              d="M73.8462 36.4286H18.4615V54.8571H73.8462V110.143H0V91.7143H55.3846V73.2857H0V18H73.8462V36.4286Z"
            />
            <path
              pathLength={props.outline ? 1 : undefined}
              d="M110.462 18.4286H165.846V110.571H147.385V36.8571H110.462V110.571H92V0H110.462V18.4286Z"
            />
            <path
              pathLength={props.outline ? 1 : undefined}
              d="M203.462 18V91.7143H240.385V18H258.846V110.143H185V18H203.462Z"
            />
            <path
              pathLength={props.outline ? 1 : undefined}
              d="M277 18H295.462V91.7143H277V18ZM332.385 18H350.846V91.7143H332.385V18ZM295.462 91.7143H332.385V110.143H295.462V91.7143Z"
            />
            <path
              pathLength={props.outline ? 1 : undefined}
              d="M442.846 36.4286H387.462V91.7143H442.846V110.143H369V18H442.846V36.4286Z"
            />
            <path
              pathLength={props.outline ? 1 : undefined}
              d="M517.385 36.4286H480.462V91.7143H517.385V36.4286ZM535.846 110.143H462V18H535.846V110.143Z"
            />
            <path
              pathLength={props.outline ? 1 : undefined}
              d="M609.385 36.8571H572.462V92.1429H609.385V36.8571ZM627.846 110.571H554V18.4286H609.385V0H627.846V110.571Z"
            />
            <path
              pathLength={props.outline ? 1 : undefined}
              d="M664.462 36.4286V54.8571H701.385V36.4286H664.462ZM719.846 73.2857H664.462V91.7143H719.846V110.143H646V18H719.846V73.2857Z"
            />
          </g>
        </g>
      </g>
      <defs>
        <mask id={mask} style="mask-type:alpha" maskUnits="userSpaceOnUse" x="0" y="0" width="720" height="129">
          <rect width="720" height="129" fill={`url(#${maskGradient})`} />
        </mask>
        <linearGradient id={maskGradient} x1="360" y1="68" x2="360" y2="129" gradientUnits="userSpaceOnUse">
          <stop stop-color="white" stop-opacity="0.7" />
          <stop offset="1" stop-color="white" stop-opacity="0" />
        </linearGradient>
      </defs>
    </svg>
  )
}
