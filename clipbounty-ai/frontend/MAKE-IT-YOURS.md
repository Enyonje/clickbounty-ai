# Make it yours

Two files hold everything that makes this site a particular business:

1. **Name, prices, plans and copy values:** `src/blueprint/brand.ts`. The page, header, footer, checkout and order complete all read it.
2. **Colours:** the palette block at the top of `src/blueprint/theme.css`. No other file holds a colour.

Page text is in `src/blueprint/page.html` (values in `{{...}}` come from brand.ts). Images are in `public/`: keep the file names, or change the paths where they are used.

## Make it yours also updates (Whop side)

Changing `src/blueprint/brand.ts` (name, prices, copy) and the palette block in `src/blueprint/theme.css` (colours) rebrands the page, checkout and order complete. These live on Whop and are not in the code, so change them there too:

- Whop app name (Whop hosting forces it as the home tab title).
- Product title (the checkout line item), the product headline (page H1) and description (hero paragraph).
- Plan titles and prices (checkout summary and amount; they must equal brand.ts): Starter, per month $24; Standard, per month $74; Pro, per month $149.
- Business name, logo and target audience.
- Plan images and the product gallery image (render them again from the new page and upload).
- Address: the footer address and the hello@ email follow the address the site is served at. To show a custom domain or a real inbox, set `domain` and `email` in `src/blueprint/brand.ts`.
- Colours: change them in one file, `src/blueprint/theme.css` (the palette block at the top: --color-accent, --color-accent-2 and the rest). The favicon is generated from it.
- Do not put a hex, rgb or hsl colour anywhere else: every other colour is a `var(--color-*)` defined in theme.css.
