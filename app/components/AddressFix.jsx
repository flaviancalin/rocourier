// app/components/AddressFix.jsx — the postal code / county / locality correction found by the
// address checks (fix on the warnings), as a button on the order and a hint in the AWB wizards.
import { useState } from "react";
import { Banner, Button, InlineStack, Text } from "@shopify/polaris";

export const addressFixOf = (warnings) => Object.assign({}, ...(warnings || []).map((w) => w.fix).filter(Boolean));

export function fixLabel(fix) {
  return [fix.zip && `cod poștal ${fix.zip}`, fix.county && `județ ${fix.county}`, fix.city && `localitate ${fix.city}`].filter(Boolean).join(" · ");
}

// On the order page: saves the correction on the order (and in Shopify when the store wants it)
export function AddressFixButton({ order, warnings, onDone, onToast }) {
  const [busy, setBusy] = useState(false);
  const fix = addressFixOf(warnings);
  if (!Object.keys(fix).length || order.awbNumber) return null;
  const apply = async () => {
    setBusy(true);
    try {
      const res = await fetch("/api/address-fix", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ orderId: order.id, fix }) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.error) throw new Error(data.error || `HTTP ${res.status}`);
      onToast?.(data.shopify === "updated" ? "Adresa a fost corectată și în Shopify" : data.shopify?.startsWith("error")
        ? `Corectat în Picklo; în Shopify nu s-a putut (${data.shopify.slice(7)})` : "Adresa a fost corectată în Picklo");
      onDone?.(data.order);
    } catch (e) {
      onToast?.(e.message);
    } finally {
      setBusy(false);
    }
  };
  return <Button size="slim" loading={busy} onClick={apply}>{`Corectează: ${fixLabel(fix)}`}</Button>;
}

// In the AWB wizards: fills the form fields, nothing is saved until the AWB is generated
export function AddressFixHint({ warnings, current, onApply }) {
  const fix = addressFixOf(warnings);
  const pending = Object.fromEntries(Object.entries(fix).filter(([k, v]) => String(current?.[k] || "").trim() !== v));
  if (!Object.keys(pending).length) return null;
  return (
    <Banner tone="info">
      <InlineStack gap="200" blockAlign="center" wrap>
        <Text>{`După adresă: ${fixLabel(pending)}`}</Text>
        <Button size="slim" onClick={() => onApply(pending)}>Folosește</Button>
      </InlineStack>
    </Banner>
  );
}
