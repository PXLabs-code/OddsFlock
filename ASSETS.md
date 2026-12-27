# OddsFlock visual assets

The OddsFlock mark in `public/mark.svg` and three inline market glyphs in `src/components/agents/products.tsx` are original geometric SVG designs. They are local and contain no fetched JavaScript, fonts, photos or remote URLs. The price chart is generated from whole-share and integer-wei contract math in `src/components/agents/impact.tsx`.

V3 draws eight asset symbols as local SVG paths in `src/components/v3/format.tsx`. The symbols identify market underlyings. No exchange or token issuer endorses this testnet. The [reference chart](src/components/v3/chart.tsx) renders timestamped public prices from the labeled venue. [Data and settlement rules](docs/v3-oracle.md) distinguish the reference chart from the three closing prices.

The user interface uses Inter Variable through `@fontsource-variable/inter` (SIL Open Font License 1.1) and operating-system fonts for Chinese. Interface icons use `lucide-react` (ISC, with retained upstream notices). The wallet QR uses `qrcode.react` locally and only encodes the website URL. Component primitives use shadcn/ui and Radix UI (MIT). See installed packages for their complete license notices.

The interface does not include wallet-provider-supplied image data or load a font, avatar, analytics script or chart from a third-party CDN. Browser screenshots in documentation show the product at the time of capture. On-chain state can change.
