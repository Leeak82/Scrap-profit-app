# Storage Unit Value Scanner

A phone-friendly resale assistant for storage unit finds. It helps identify items, research current asking prices, calculate estimates from verified comps, calculate scrap value from user-supplied yard rates, save inventory, and generate marketplace listings.

## Live app

https://scrap-profit-app.onrender.com

The Render deployment serves both the PWA frontend and its optional live-search backend from one URL. If no search-provider keys are configured, the app fails transparently and remains usable with manual comps and research links.

## What it does

- Opens Google Lens and eBay image search for item identification.
- Builds research links for eBay sold, eBay active, Google Shopping, Facebook Marketplace, OfferUp, Amazon, WorthPoint search, part-number search, and local buyers.
- Calculates floor price, fair price, fast-sale price, and hold-out price from realistic comps.
- Saves inventory in browser local storage.
- Generates a copy-ready Marketplace/Craigslist style post.
- Includes an optional scrap metal calculator that requires the user to enter current local yard rates; it does not assume a live metal price.
- Works as a static web app and installable PWA.

## How to run in Termux

```bash
cd ~
pkg install git -y
git clone https://github.com/Leeak82/Scrap-profit-app.git
cd Scrap-profit-app
termux-open index.html
```

If Chrome does not open it correctly:

```bash
cp -r ~/Scrap-profit-app ~/storage/downloads/ValueScanner
termux-open ~/storage/downloads/ValueScanner/index.html
```

## How to use

1. Tap Google Lens or eBay Image Search.
2. Identify the item as close as possible.
3. Paste the item name into the app.
4. Use the research links to find real sold/active comps.
5. Enter low and high realistic comp prices.
6. Tap Analyze Value.
7. Save the item to inventory or copy the generated listing post.

## Pricing logic

The app does not pretend to know exact live prices without verification. It uses your low/high comp inputs, condition, and urgency to calculate a resale estimate. Live search results are asking/search prices and must be checked for relevance. Scrap calculations require current yard rates entered by the user.

- Floor price: lowest safe quick-sale number.
- Fast-sale price: good listing price when you want it gone quickly.
- Fair price: normal reasonable resale price.
- Hold-out price: higher listing price when you can wait.

## Free-first design

This version avoids paid API lock-in. It uses smart research links instead of requiring keys. Later, optional API integrations can be added for automatic results.

Possible future add-ons:

- eBay Browse API
- Google Shopping data provider
- Barcode lookup API
- OCR for labels/model numbers
- Image classification API
- Export inventory to CSV

## Repo

https://github.com/Leeak82/Scrap-profit-app

## Support

[![Buy Me A Coffee](https://img.shields.io/badge/Buy%20Me%20a%20Coffee-support-FFDD00?logo=buymeacoffee&logoColor=black)](https://buymeacoffee.com/anthonyleebuilds)
