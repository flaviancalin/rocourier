// app/components/Invoice.jsx — manual invoicing UI shared by the two AWB wizards and the order page.
//   <InvoiceStep>   the "Facturare" step of the AWB wizard (options sent with the AWB request)
//   <InvoiceCard>   invoice status on the order page: PDF, void, credit note, new invoice
//   downloadInvoice the PDF (SmartBill through Picklo) or the provider's public link
import { useState } from "react";
import { BlockStack, InlineStack, Text, Checkbox, TextField, Select, Banner, Badge, Button, Card, Modal } from "@shopify/polaris";
import { useTranslation } from "../context/i18n.jsx";

export const hasActiveInvoice = (o) => !!(o?.invoiceNumber && !["cancelled", "reversed"].includes(o.invoiceStatus));

// Initial wizard state for an order
export function defaultInvoiceOptions(setup, order) {
  return { issue: !!setup?.enabled && !hasActiveInvoice(order), dateMode: "today", includeShipping: true, mentions: "", sendEmail: false };
}

const STATUS_TONE = { issued: "success", collected: "success", cancelled: undefined, reversed: "warning" };

export function InvoiceStep({ setup, order, value, onChange, email, standalone = false }) {
  const { t } = useTranslation();
  const set = (k) => (v) => onChange({ ...value, [k]: v });
  if (!setup?.enabled) {
    return (
      <Banner tone="info" action={{ content: t("inv_open_settings"), url: "/app/settings" }}>
        <Text>{t("inv_not_connected")}</Text>
      </Banner>
    );
  }
  if (!standalone && hasActiveInvoice(order)) {
    return <Banner tone="success"><Text>{t("inv_already", { number: `${order.invoiceSeries || ""}${order.invoiceNumber}` })}</Text></Banner>;
  }
  const providerSends = setup.provider === "smartbill" || setup.provider === "oblio";
  return (
    <BlockStack gap="400">
      <InlineStack align="space-between" blockAlign="center" wrap>
        {standalone ? <span /> : <Checkbox label={<Text fontWeight="semibold">{t("inv_issue")}</Text>} checked={value.issue} onChange={set("issue")} />}
        <Badge>{t("inv_provider", { provider: setup.providerName, series: setup.series || "—" })}</Badge>
      </InlineStack>
      {!setup.series && (
        <Banner tone="warning" action={{ content: t("inv_open_settings"), url: "/app/settings" }}><Text>{t("inv_no_series")}</Text></Banner>
      )}
      {setup.auto && !standalone && <Text tone="subdued" variant="bodySm">{t("inv_auto_note", { when: t(`inv_auto_${setup.auto}`) })}</Text>}
      {value.issue && (
        <BlockStack gap="300">
          <Select label={t("inv_date")} value={value.dateMode} onChange={set("dateMode")}
            options={[{ label: t("inv_date_today"), value: "today" }, { label: t("inv_date_order"), value: "order" }]} />
          <TextField label={t("inv_mentions")} value={value.mentions} onChange={set("mentions")} multiline={2} autoComplete="off"
            placeholder={t("inv_mentions_ph", { order: order?.shopifyOrderName || "" })} maxLength={1000} />
          <Checkbox label={t("inv_shipping")} checked={value.includeShipping} onChange={set("includeShipping")} />
          <Checkbox label={t("inv_email")} checked={value.sendEmail} onChange={set("sendEmail")} disabled={!email}
            helpText={email === true ? undefined : !email ? t("inv_no_email") : providerSends ? t("inv_email_help", { provider: setup.providerName, email }) : t("inv_email_help_picklo", { email })} />
          {!standalone && <Text tone="subdued" variant="bodySm">{t("inv_after_awb")}</Text>}
        </BlockStack>
      )}
    </BlockStack>
  );
}

export async function downloadInvoice(order) {
  // Open the tab right away (keeps the click's popup permission) for providers with a public link
  if (order.invoiceProvider !== "smartbill" && order.invoiceUrl) {
    window.open(order.invoiceUrl, "_blank", "noopener");
    return;
  }
  const res = await fetch(`/api/invoice?orderId=${encodeURIComponent(order.id)}`);
  if (!res.ok) throw new Error((await res.text()).slice(0, 200));
  if ((res.headers.get("Content-Type") || "").includes("json")) {
    const { url } = await res.json();
    if (url) window.open(url, "_blank", "noopener");
    return;
  }
  const blob = await res.blob();
  const href = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = href;
  a.download = `Factura_${order.invoiceSeries || ""}${order.invoiceNumber}.pdf`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(href), 5000);
}

async function post(body) {
  const res = await fetch("/api/invoice", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

export function InvoiceCard({ setup, order, onChanged, onToast }) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(null);
  const [error, setError] = useState(null);
  const [confirm, setConfirm] = useState(null); // "cancel" | "reverse"
  const [issuing, setIssuing] = useState(false);
  const [opts, setOpts] = useState(() => ({ ...defaultInvoiceOptions(setup, order), issue: true }));
  const number = order.invoiceNumber ? `${order.invoiceSeries || ""}${order.invoiceNumber}` : null;
  const active = hasActiveInvoice(order);
  const providerName = { smartbill: "SmartBill", oblio: "Oblio", fgo: "FGO" }[order.invoiceProvider] || setup?.providerName || "";

  async function run(name, fn) {
    setBusy(name); setError(null);
    try { await fn(); } catch (e) { setError(e.message); } finally { setBusy(null); }
  }
  const issue = () => run("issue", async () => {
    const r = await post({ intent: "issue", orderId: order.id, ...opts });
    setIssuing(false);
    onToast?.(t("inv_issued_toast", { number: `${r.invoice.series}${r.invoice.number}` }));
    onChanged?.();
  });
  const undo = (mode) => run(mode, async () => {
    const r = await post({ intent: mode, orderId: order.id });
    setConfirm(null);
    onToast?.(mode === "reverse" ? t("inv_reversed_toast", { number: `${r.reversed?.series || ""}${r.reversed?.number || ""}` }) : t("inv_cancelled_toast"));
    onChanged?.();
  });

  return (
    <Card>
      <BlockStack gap="300">
        <InlineStack align="space-between" blockAlign="center">
          <Text variant="headingSm" as="h3">{t("inv_card_title")}</Text>
          {order.invoiceStatus && number && <Badge tone={STATUS_TONE[order.invoiceStatus]}>{t(`inv_status_${order.invoiceStatus}`)}</Badge>}
        </InlineStack>
        {error && <Banner tone="critical" onDismiss={() => setError(null)}><Text>{error}</Text></Banner>}
        {number ? (
          <BlockStack gap="100">
            <Text fontWeight="semibold">{number} <Text as="span" tone="subdued" variant="bodySm">· {providerName}</Text></Text>
            {order.invoiceIssuedAt && <Text tone="subdued" variant="bodySm">{t("inv_issued_at", { date: new Date(order.invoiceIssuedAt).toLocaleDateString("ro-RO") })}</Text>}
            {order.invoiceReverseNumber && <Text tone="subdued" variant="bodySm">{t("inv_storno", { number: order.invoiceReverseNumber })}</Text>}
          </BlockStack>
        ) : (
          <Text tone="subdued">{setup?.enabled ? t("inv_none") : t("inv_not_connected")}</Text>
        )}
        <InlineStack gap="200" wrap>
          {number && (order.invoiceProvider === "smartbill" || order.invoiceUrl) && (
            <Button size="slim" loading={busy === "pdf"} onClick={() => run("pdf", () => downloadInvoice(order))}>
              {order.invoiceProvider === "smartbill" ? t("inv_download") : t("inv_open")}
            </Button>
          )}
          {active && <Button size="slim" tone="critical" onClick={() => setConfirm("cancel")}>{t("inv_cancel")}</Button>}
          {active && <Button size="slim" onClick={() => setConfirm("reverse")}>{t("inv_reverse")}</Button>}
          {!active && setup?.enabled && !issuing && (
            <Button size="slim" variant="primary" onClick={() => setIssuing(true)}>{number ? t("inv_new") : t("inv_issue")}</Button>
          )}
          {!setup?.enabled && <Button size="slim" url="/app/settings">{t("inv_open_settings")}</Button>}
        </InlineStack>
        {issuing && (
          <BlockStack gap="300">
            <InvoiceStep standalone setup={setup} order={order} value={opts} onChange={(v) => setOpts({ ...v, issue: true })} email={order.customerEmail} />
            <InlineStack gap="200">
              <Button variant="primary" loading={busy === "issue"} onClick={issue}>{t("inv_issue")}</Button>
              <Button onClick={() => setIssuing(false)}>{t("inv_cancel_btn")}</Button>
            </InlineStack>
          </BlockStack>
        )}
      </BlockStack>
      {confirm && (
        <Modal open onClose={() => setConfirm(null)}
          title={confirm === "reverse" ? t("inv_reverse") : t("inv_cancel")}
          primaryAction={{ content: confirm === "reverse" ? t("inv_reverse") : t("inv_cancel"), destructive: true, loading: busy === confirm, onAction: () => undo(confirm) }}
          secondaryActions={[{ content: t("inv_cancel_btn"), onAction: () => setConfirm(null) }]}>
          <Modal.Section>
            <Text>{t(confirm === "reverse" ? "inv_reverse_confirm" : "inv_cancel_confirm", { number, provider: providerName })}</Text>
          </Modal.Section>
        </Modal>
      )}
    </Card>
  );
}
