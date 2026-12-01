// app/utils/cod.js — the cash-on-delivery amount an AWB gets by default, from the merchant's
// AWB settings (shared by the server and the AWB wizards so both show the same number).
//   codIncludeShipping false → the courier collects only the products (the shipping the customer
//                              paid is left out, e.g. when the merchant offers it on delivery)
//   codRound true            → whole units (12.49 → 12, 12.50 → 13)
export function defaultCodAmount(order, settings) {
  let cod = Number(order?.codAmount) || 0;
  if (cod <= 0) return 0;
  if (settings?.codIncludeShipping === false) cod = Math.max(0, cod - (Number(order?.shippingCharged) || 0));
  if (settings?.codRound) cod = Math.round(cod);
  return Math.round(cod * 100) / 100;
}

export const defaultPayer = (settings) => (settings?.defaultShipmentPayer === "sender" ? "sender" : "recipient");

// Only what the browser needs
export const awbDefaults = (settings) => ({
  codIncludeShipping: settings?.codIncludeShipping !== false,
  codRound: !!settings?.codRound,
  defaultShipmentPayer: defaultPayer(settings),
});
