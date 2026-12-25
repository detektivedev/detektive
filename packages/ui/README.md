# @detektive/ui

The Detektive brand, shared by `apps/docs` and `apps/web`. It holds a theme, fonts and logos, not
components: those come from [daisyUI](https://daisyui.com/components/), which is CSS only and works
the same in Angular templates and Starlight pages.

- `@detektive/ui/theme.css`: Tailwind CSS 4 and daisyUI theme, light and dark. Import it after
  Tailwind.
- `@detektive/ui/fonts.css`: Josefin Sans for headings, Atkinson Hyperlegible for text and code.
- `@detektive/ui/assets/*`: logos and the intro animation. `*-on-dark` files are for dark grounds.

daisyUI classes take a `d-` prefix: `d-btn d-btn-neutral`, `d-card`, `d-badge`.

Use `neutral` for main buttons. `primary` is the red of the hat band and marks the one thing that
needs attention, so it is not a button colour.
