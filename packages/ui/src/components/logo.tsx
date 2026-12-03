import { type ComponentProps } from "solid-js"

export const Mark = (props: { class?: string }) => {
  return (
    <svg
      data-component="logo-mark"
      classList={{ [props.class ?? ""]: !!props.class }}
      viewBox="0 0 16 20"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
    >
      <path data-slot="logo-logo-mark-shadow" d="M4 12H12V16H4Z" fill="var(--icon-weak-base)" />
      <path
        data-slot="logo-logo-mark-s"
        d="M0 0H16V6H12V4H4V8H16V20H0V14H4V16H12V12H0Z"
        fill="var(--icon-strong-base)"
      />
    </svg>
  )
}

export const Splash = (props: Pick<ComponentProps<"svg">, "ref" | "class">) => {
  return (
    <svg
      ref={props.ref}
      data-component="logo-splash"
      classList={{ [props.class ?? ""]: !!props.class }}
      viewBox="0 0 80 100"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
    >
      <path d="M20 60H60V80H20Z" fill="var(--icon-base)" />
      <path d="M0 0H80V30H60V20H20V40H80V100H0V70H20V80H60V60H0Z" fill="var(--icon-strong-base)" />
    </svg>
  )
}

export const Logo = (props: { class?: string }) => {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 234 42"
      fill="none"
      classList={{ [props.class ?? ""]: !!props.class }}
    >
      <g>
        <path d="M18 30H0V24H18V30Z" fill="var(--icon-weak-base)" />
        <path d="M24 12H6V18H24V36H0V30H18V24H0V6H24V12Z" fill="var(--icon-base)" />
        <path d="M48 36H36V18H48V36Z" fill="var(--icon-weak-base)" />
        <path d="M36 6H54V36H48V12H36V36H30V0H36V6Z" fill="var(--icon-base)" />
        <path d="M78 30H66V18H78V30Z" fill="var(--icon-weak-base)" />
        <path d="M66 6V30H78V6H84V36H60V6H66Z" fill="var(--icon-base)" />
        <path d="M108 30H96V18H108V30Z" fill="var(--icon-weak-base)" />
        <path d="M90 6H96V30H90V6ZM108 6H114V30H108V6ZM96 30H108V36H96V30Z" fill="var(--icon-base)" />
        <path d="M144 30H126V18H144V30Z" fill="var(--icon-weak-base)" />
        <path d="M144 12H126V30H144V36H120V6H144V12Z" fill="var(--icon-strong-base)" />
        <path d="M168 30H156V18H168V30Z" fill="var(--icon-weak-base)" />
        <path d="M168 12H156V30H168V12ZM174 36H150V6H174V36Z" fill="var(--icon-strong-base)" />
        <path d="M198 30H186V18H198V30Z" fill="var(--icon-weak-base)" />
        <path d="M198 12H186V30H198V12ZM204 36H180V6H198V0H204V36Z" fill="var(--icon-strong-base)" />
        <path d="M234 24V30H216V24H234Z" fill="var(--icon-weak-base)" />
        <path d="M216 12V18H228V12H216ZM234 24H216V30H234V36H210V6H234V24Z" fill="var(--icon-strong-base)" />
      </g>
    </svg>
  )
}
