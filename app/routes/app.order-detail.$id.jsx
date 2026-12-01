// app/routes/app.orders.$id.jsx
import { json } from "@remix-run/node";
import { boundary } from "@shopify/shopify-app-remix/server";
import { useLoaderData, useNavigate } from "@remix-run/react";
import { orderLocations } from "../services/ship-locations.server.js";
import { computeProfit } from "../services/profit.server.js";
import { authenticate } from "../shopify.server.js";
import { getOrder } from "../models/order.server.js";
import { orderWarnings, courierFromRules } from "../services/order-checks.server.js";
import { listActivity } from "../services/activity.server.js";
import { prisma } from "../db.server.js";
import { invoiceSetup } from "../services/invoice.server.js";
import { awbDefaults as awbDefaultsFor, defaultCodAmount } from "../utils/cod.js";
import { InvoiceStep, InvoiceCard, defaultInvoiceOptions } from "../components/Invoice.jsx";
import { AddressFixButton, AddressFixHint } from "../components/AddressFix.jsx";
import { useEffect, useState } from "react";
import { useTranslation } from "../context/i18n.jsx";
import {
  Page, Layout, Card, BlockStack, InlineStack, Text, Badge,
  Button, Divider, Box, Banner, Modal, Select, RadioButton,
  TextField, Spinner, Toast, Frame, Checkbox, FormLayout,
} from "@shopify/polaris";

export async function loader({ request, params }) {
  const { session, admin } = await authenticate.admin(request);
  const order = await getOrder(session.shop, params.id);
  if (!order) throw new Response("Not found", { status: 404 });

  const settings = await prisma.shopSettings.findUnique({
    where: { shop: session.shop },
    select: {
      fanEnabled: true, samedayEnabled: true,
      cargusEnabled: true, glsEnabled: true, packetaEnabled: true, dpdEnabled: true,
      validateAddresses: true, refusalWarnThreshold: true, routingRules: true,
      invoiceProvider: true, smartbillTVA: true, oblioTVA: true, fgoTVA: true, paymentFeePercent: true,
      multiLocationEnabled: true, autoCourierMode: true,
    },
  });
  const [warnings, activity, returns, fullSettings] = await Promise.all([
    order.awbNumber ? [] : orderWarnings(session.shop, order, settings),
    listActivity(session.shop, { orderId: order.id, take: 30 }),
    prisma.returnRequest.findMany({ where: { shop: session.shop, orderId: order.id }, orderBy: { createdAt: "desc" }, omit: { returnLabelRef: true } }),
    prisma.shopSettings.findUnique({ where: { shop: session.shop } }),
  ]);
  // Routing rules suggest a courier for the AWB wizard
  const suggestedCourier = order.awbNumber ? null : courierFromRules({ ...settings, routingRules: settings?.routingRules }, order);
  const profit = computeProfit(order, settings);
  // Several ship-from locations: the wizard offers them, preselecting the one Shopify assigned
  let shipFrom = null;
  if (settings?.multiLocationEnabled) {
    const locations = await prisma.shipLocation.findMany({ where: { shop: session.shop, active: true }, orderBy: { name: "asc" },
      select: { id: true, name: true, city: true, isSupplier: true, shopifyLocationId: true } });
    const current = order.shipFromLocationId ? locations.find((l) => l.id === order.shipFromLocationId) : null;
    let assigned = [];
    if (!order.awbNumber && locations.length) assigned = await orderLocations(admin, order);
    const suggested = locations.find((l) => l.shopifyLocationId === assigned[0]?.shopifyLocationId) || null;
    shipFrom = { locations, current, suggestedId: suggested?.id || "", split: assigned.length > 1 ? assigned.map((a) => a.name) : null };
  }
  // Invoicing: provider name and series only — the credentials stay on the server
  return json({ order, settings, warnings, activity, returns, suggestedCourier, profit, shipFrom, invoice: invoiceSetup(fullSettings), awbDefaults: awbDefaultsFor(fullSettings) });
}

// ── Static service lists (fallback if live fetch fails) ───────────────────────
const COURIER_SERVICES = {
  fan: [
    { label: "Standard",                          value: "Standard" },
    { label: "RedCode",                           value: "RedCode" },
    { label: "Export",                            value: "Export" },
    { label: "Cont Colector (FANbox)",            value: "Cont Colector" },
    { label: "Produse Albe",                      value: "Produse Albe" },
    { label: "Transport Marfă",                   value: "Transport Marfa" },
    { label: "Transport Marfă Produse Albe",      value: "Transport Marfa Produse Albe" },
  ],
  sameday: [
    { label: "Standard",                          value: "T" },
    { label: "Locker (NextDay)",                  value: "LN" },
    { label: "Express",                           value: "E" },
  ],
  cargus: [
    { label: "Standard",                          value: "10" },
    { label: "Economic Standard (< 31 kg)",       value: "34" },
    { label: "Standard Plus (31–50 kg)",          value: "35" },
    { label: "Palet (> 50 kg)",                   value: "36" },
    { label: "Pudo point / Easy Collect",         value: "38" },
    { label: "Standard Multipiece",              value: "39" },
  ],
  gls: [
    { label: "Business Parcel",                   value: "standard" },
  ],
  packeta: [
    { label: "Standard",                          value: "standard" },
  ],
  dpd: [
    { label: "Serviciul din setări",              value: "" },
  ],
};

const COURIER_LABELS = {
  fan: "FAN Courier", sameday: "Sameday",
  cargus: "Cargus", gls: "GLS", packeta: "Packeta", dpd: "DPD",
};

const STATUS_CONFIG = {
  pending:          { tone: "warning",   icon: "⏳", key: "status_pending" },
  generated:        { tone: "info",      icon: "🏷️", key: "status_generated" },
  picked_up:        { tone: "info",      icon: "📤", key: "status_picked_up" },
  in_transit:       { tone: "attention", icon: "🚚", key: "status_in_transit" },
  out_for_delivery: { tone: "success",   icon: "🏠", key: "status_out_for_delivery" },
  delivered:        { tone: "success",   icon: "✅", key: "status_delivered" },
  returned:         { tone: "critical",  icon: "↩️", key: "status_returned" },
  failed:           { tone: "critical",  icon: "❌", key: "status_failed" },
};

const FAN_OBS_KEYS = [
  "fan_obs_urgent", "fan_obs_monday", "fan_obs_contact_phone", "fan_obs_fragile",
  "fan_obs_personal_id", "fan_obs_stamp", "fan_obs_after_16", "fan_obs_interval",
];

function needsPickupPoint(courier, service, glsParcelShop) {
  if (courier === "fan")     return service === "Cont Colector";
  if (courier === "sameday") return /^LN|locker|easybox/i.test(String(service));
  if (courier === "cargus")  return String(service) === "38";
  if (courier === "packeta") return true;
  if (courier === "gls")     return !!glsParcelShop;
  return false;
}

function defaultServiceFor(courier, isPickup, services) {
  const opts = services || COURIER_SERVICES[courier] || [];
  if (isPickup) {
    const locker = opts.find((o) =>
      /locker|fanbox|colector|ln|pudo|packeta/i.test(o.label + o.value)
    );
    if (locker) return locker.value;
  }
  return opts[0]?.value || "standard";
}

// Contract prices from every connected courier, cheapest first
function RateCompare({ orderId, current, auto, onChoose }) {
  const [rates, setRates] = useState(null);
  const [choice, setChoice] = useState(null);
  const [loading, setLoading] = useState(false);
  const load = async () => {
    setLoading(true);
    try {
      const body = await (await fetch(`/api/compare-rates?orderId=${encodeURIComponent(orderId)}`)).json();
      setRates(body.rates || []);
      setChoice(body.choice || null);
    } catch (_) { setRates([]); }
    setLoading(false);
  };
  // Automatic courier choice is on: show the recommendation without a click
  useEffect(() => { if (auto) load(); }, [auto, orderId]);
  return (
    <Card>
      <BlockStack gap="200">
        <InlineStack align="space-between" blockAlign="center">
          <Text variant="headingMd" fontWeight="semibold">Cost transport pe curieri</Text>
          <Button size="slim" onClick={load} loading={loading}>{rates ? "Reîncarcă" : "Compară"}</Button>
        </InlineStack>
        {rates && (rates.length === 0 ? <Text tone="subdued">Niciun curier activ.</Text> : rates.map((r, i) => (
          <InlineStack key={r.courier} align="space-between">
            <Text fontWeight={r.courier === current ? "semibold" : "regular"}>{r.name}{r.courier === current ? " (ales de client)" : ""}</Text>
            <Text tone={r.price == null ? "subdued" : i === 0 ? "success" : undefined}>
              {r.price != null ? `${r.price.toFixed(2)} RON` : r.error ? "eroare" : "—"}
            </Text>
          </InlineStack>
        )))}
        {rates?.some((r) => r.error) && <Text tone="subdued" variant="bodySm">{rates.filter((r) => r.error).map((r) => `${r.name}: ${r.error}`).join(" · ")}</Text>}
        {rates?.some((r) => r.source === "fixed") && <Text tone="subdued" variant="bodySm">Unde curierul nu are API de tarife, e folosit prețul din Setări → Livrare &amp; verificări.</Text>}
        {choice?.courier && choice.courier !== current && (
          <Banner tone="info" title={`Recomandat: ${COURIER_LABELS[choice.courier] || choice.courier}`}
            action={onChoose ? { content: "Generează AWB cu acest curier", onAction: () => onChoose(choice.courier) } : undefined}>
            <Text>{choice.reason}</Text>
          </Banner>
        )}
      </BlockStack>
    </Card>
  );
}

export default function OrderDetail() {
  const { order, settings, warnings = [], activity = [], returns = [], suggestedCourier, profit, shipFrom, invoice: invoiceSetupInfo = { enabled: false }, awbDefaults = {} } = useLoaderData();
  const navigate = useNavigate();
  const { t }    = useTranslation();
  const FAN_OBSERVATIONS = FAN_OBS_KEYS.map((k) => t(k));

  // ── Page-level state ───────────────────────────────────────────────────────
  const [generating, setGenerating]   = useState(false);
  const [tracking, setTracking]       = useState(false);
  const [deleting, setDeleting]       = useState(false);
  const [confirmedAt, setConfirmedAt] = useState(order.customerConfirmedAt || null);
  const [confirming, setConfirming]   = useState(false);
  const [trackEvents, setTrackEvents] = useState(order.events || []);
  const [wizardOpen, setWizardOpen]   = useState(false);
  const [wizardStep, setWizardStep]   = useState(1);
  const [invoiceOpts, setInvoiceOpts] = useState(() => defaultInvoiceOptions(invoiceSetupInfo, order));
  const [deleteOpen, setDeleteOpen]   = useState(false);
  const [toast, setToast]             = useState(null);
  const [error, setError]             = useState(null);
  const [liveServices, setLiveServices] = useState({});
  const [loadingServices, setLoadingServices] = useState(false);

  const isPickupOrder = order.shippingMethod === "pickup_point";

  // ── Step 1: Courier + Service + Options ───────────────────────────────────
  const [courier, setCourier] = useState(order.courierType || "fan");
  const [service, setService] = useState(() =>
    defaultServiceFor(order.courierType || "fan", isPickupOrder, null)
  );
  const [fanObservations, setFanObservations] = useState([]);
  const [openPackage, setOpenPackage]           = useState(false);
  const [saturdayDelivery, setSaturdayDelivery] = useState(false);
  const [morningDelivery, setMorningDelivery]   = useState(false);
  const [glsParcelShop, setGlsParcelShop]       = useState(
    isPickupOrder && order.courierType === "gls"
  );
  const [cargusReimbursement, setCargusReimbursement] = useState("cash");
  const [swapService, setSwapService]           = useState(false);

  // ── Step 2: Recipient + Pickup point ──────────────────────────────────────
  const [recipientName,    setRecipientName]    = useState(order.customerName    || "");
  const [recipientPhone,   setRecipientPhone]   = useState(order.customerPhone   || "");
  const [recipientEmail,   setRecipientEmail]   = useState(order.customerEmail   || "");
  const [recipientAddress, setRecipientAddress] = useState(order.shippingAddress1 || "");
  const [recipientAddressDetails, setRecipientAddressDetails] = useState("");
  const [recipientCity,    setRecipientCity]    = useState(order.shippingCity    || "");
  const [recipientCounty,  setRecipientCounty]  = useState(order.shippingCounty  || "");
  const [recipientZip,     setRecipientZip]     = useState(order.shippingZip     || "");
  const [recipientCountry, setRecipientCountry] = useState(order.shippingCountry || "RO");
  const [companyName,      setCompanyName]      = useState("");
  const [selectedPickupPoint, setSelectedPickupPoint] = useState(
    isPickupOrder && order.pickupPointId
      ? { externalId: order.pickupPointId, name: order.pickupPointName || "", address: order.pickupPointAddress || "" }
      : null
  );
  const [pickupSearch, setPickupSearch]     = useState("");
  const [pickupPoints, setPickupPoints]     = useState([]);
  const [loadingPickupPoints, setLoadingPickupPoints] = useState(false);

  // ── Step 3: Content ───────────────────────────────────────────────────────
  const [weight,       setWeight]       = useState(String(order.weight || 1));
  const [packageCount, setPackageCount] = useState(String(order.packageCount || 1));
  const [height,       setHeight]       = useState("0");
  const [width,        setWidth]        = useState("0");
  const [length,       setLength]       = useState("0");
  const [codAmount,    setCodAmount]    = useState(String(defaultCodAmount(order, awbDefaults)));
  const [declaredValue, setDeclaredValue] = useState("0");
  const [shipmentPayer, setShipmentPayer] = useState(awbDefaults.defaultShipmentPayer || "recipient");
  const [shipFromId, setShipFromId] = useState(shipFrom?.suggestedId || "");
  const [insuredValue,  setInsuredValue]  = useState("0");

  // ── Step 4: Observations ──────────────────────────────────────────────────
  const [observations,     setObservations]     = useState("");
  const [notifyCustomer,   setNotifyCustomer]   = useState(false);
  const [markAsDispatched, setMarkAsDispatched] = useState(false);

  // ── Helpers ───────────────────────────────────────────────────────────────
  async function loadPickupPointsForCourier(c) {
    setLoadingPickupPoints(true);
    setPickupPoints([]);
    setPickupSearch("");
    try {
      const res  = await fetch(`/api/pickup-points?shop=${encodeURIComponent(order.shop)}&courier=${c}`);
      const data = await res.json();
      setPickupPoints(data.points || []);
    } catch (_) {
      setPickupPoints([]);
    } finally {
      setLoadingPickupPoints(false);
    }
  }

  function handleCourierChange(newCourier) {
    setCourier(newCourier);
    const opts = liveServices[newCourier] || COURIER_SERVICES[newCourier] || [];
    const svc  = defaultServiceFor(newCourier, false, opts);
    setService(svc);
    setFanObservations([]);
    setOpenPackage(false); setSaturdayDelivery(false); setMorningDelivery(false);
    setGlsParcelShop(false); setSwapService(false);
    setSelectedPickupPoint(null); setPickupPoints([]);
    if (needsPickupPoint(newCourier, svc, false)) loadPickupPointsForCourier(newCourier);
  }

  function handleServiceChange(newService) {
    setService(newService);
    setSelectedPickupPoint(null); setPickupPoints([]);
    if (needsPickupPoint(courier, newService, glsParcelShop)) {
      loadPickupPointsForCourier(courier);
    }
  }

  function toggleFanObs(obs) {
    setFanObservations((prev) => {
      if (prev.includes(obs)) return prev.filter((o) => o !== obs);
      if (prev.length >= 3)   return prev; // max 3
      return [...prev, obs];
    });
  }

  // ── Open wizard ───────────────────────────────────────────────────────────
  async function openWizard(forCourier) {
    // Called with a courier from the price recommendation; from buttons it gets the click event
    const c = typeof forCourier === "string" ? forCourier : courier;
    if (c !== courier) { setCourier(c); setFanObservations([]); }
    setWizardStep(1);
    setError(null);
    setInvoiceOpts(defaultInvoiceOptions(invoiceSetupInfo, order));
    setWizardOpen(true);
    setLoadingServices(true);
    try {
      const res  = await fetch("/api/courier-services");
      const data = await res.json();
      setLiveServices(data);
      const opts = data[c] || COURIER_SERVICES[c] || [];
      const svc  = defaultServiceFor(c, isPickupOrder, opts);
      setService(svc);
      if (needsPickupPoint(c, svc, glsParcelShop)) loadPickupPointsForCourier(c);
    } catch (_) {
      if (needsPickupPoint(c, service, glsParcelShop)) loadPickupPointsForCourier(c);
    } finally {
      setLoadingServices(false);
    }
  }

  // ── Generate AWB ──────────────────────────────────────────────────────────
  async function handleGenerateAwb() {
    setGenerating(true);
    setError(null);

    const allObservations = [
      ...fanObservations,
      ...(observations ? [observations] : []),
    ].join(", ");

    try {
      const res = await fetch("/api/generate-awb", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          orderId: order.id,
          courierOverride: courier,
          serviceOverride: service,
          // Recipient overrides
          recipientName:    recipientName    || undefined,
          recipientPhone:   recipientPhone   || undefined,
          recipientEmail:   recipientEmail   || undefined,
          recipientAddress: recipientAddress || undefined,
          recipientCity:    recipientCity    || undefined,
          recipientCounty:  recipientCounty  || undefined,
          recipientZip:     recipientZip     || undefined,
          recipientCountry: recipientCountry || undefined,
          // Content
          weightOverride:       parseFloat(weight)      || 1,
          packageCountOverride: parseInt(packageCount)  || 1,
          height:   parseFloat(height)  || 0,
          width:    parseFloat(width)   || 0,
          length:   parseFloat(length)  || 0,
          codAmountOverride: parseFloat(codAmount),
          declaredValue:     parseFloat(declaredValue) || 0,
          shipmentPayer,
          insuredValue: parseFloat(insuredValue) || 0,
          // Options
          openPackage:      openPackage      || undefined,
          saturdayDelivery: saturdayDelivery || undefined,
          morningDelivery:  morningDelivery  || undefined,
          swapService:      swapService      || undefined,
          glsParcelShop:    (courier === "gls" && glsParcelShop) || undefined,
          cargusReimbursement: courier === "cargus" ? cargusReimbursement : undefined,
          observationsOverride: allObservations || undefined,
          pickupPointIdOverride: selectedPickupPoint?.externalId || undefined,
          // Step 4
          notifyCustomer:   notifyCustomer   || undefined,
          markAsDispatched: markAsDispatched || undefined,
          shipFromLocationId: shipFromId || undefined,
          invoice: invoiceSetupInfo.enabled && invoiceOpts.issue ? invoiceOpts : undefined,
        }),
      });
      const data = await res.json();
      if (data.success) {
        setToast(data.invoiceError
          ? t("inv_awb_ok_inv_fail", { awb: data.awbNumber, error: data.invoiceError })
          : data.invoice?.number
            ? t("inv_awb_and_inv", { awb: data.awbNumber, number: `${data.invoice.series}${data.invoice.number}` })
            : t("awb_generated_toast", { n: data.awbNumber }));
        setWizardOpen(false);
        setTimeout(() => navigate(`/app/order-detail/${order.id}`, { replace: true }), 1200);
      } else {
        setError(data.error || "AWB generation failed");
        setWizardStep(5); // stay on last step to show error
      }
    } catch (e) {
      setError(e.message);
    } finally {
      setGenerating(false);
    }
  }

  // ── Customer confirmation (WhatsApp) ───────────────────────────────────────
  async function toggleConfirmed() {
    setConfirming(true);
    try {
      const res = await fetch("/api/order-confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ orderId: order.id, confirmed: !confirmedAt }),
      });
      const data = await res.json();
      if (data.success) setConfirmedAt(data.customerConfirmedAt);
      else setError(data.error || "Nu am putut salva confirmarea");
    } catch (e) {
      setError(e.message);
    } finally {
      setConfirming(false);
    }
  }

  // ── Delete AWB ─────────────────────────────────────────────────────────────
  async function handleDeleteAwb() {
    setDeleting(true);
    try {
      const res  = await fetch("/api/delete-awb", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ orderId: order.id }),
      });
      const data = await res.json();
      if (data.success) {
        setToast(t("delete_success"));
        setDeleteOpen(false);
        setTimeout(() => navigate(`/app/order-detail/${order.id}`, { replace: true }), 1000);
      } else {
        setError(data.error || "Delete failed");
        setDeleteOpen(false);
      }
    } catch (e) {
      setError(e.message);
      setDeleteOpen(false);
    } finally {
      setDeleting(false);
    }
  }

  async function handleTrackAwb() {
    if (!order.awbNumber) return;
    setTracking(true);
    try {
      const res  = await fetch(`/api/track-awb?orderId=${order.id}`);
      const data = await res.json();
      if (data.events) setTrackEvents(data.events);
    } catch (_) {
      setToast(t("tracking_error"));
    } finally {
      setTracking(false);
    }
  }

  // ── Wizard step rendering ─────────────────────────────────────────────────
  const serviceOptions = liveServices[courier] || COURIER_SERVICES[courier] || [{ label: "Standard", value: "standard" }];
  const showPickup     = needsPickupPoint(courier, service, glsParcelShop);

  function StepIndicator() {
    const steps = [t("step_courier"), t("step_recipient"), t("step_content"), t("step_billing"), t("step_notes")];
    return (
      <div style={{ display: "flex", borderRadius: 6, overflow: "hidden", marginBottom: 20, border: "1px solid #ddd" }}>
        {steps.map((label, i) => {
          const n = i + 1;
          const active = n === wizardStep;
          const done   = n < wizardStep;
          return (
            <div
              key={n}
              onClick={() => done && setWizardStep(n)}
              style={{
                flex: 1, padding: "10px 4px", textAlign: "center", fontSize: 13,
                fontWeight: active ? 600 : 400,
                background: active ? "#008060" : done ? "#00a374" : "#f5f5f5",
                color: (active || done) ? "#fff" : "#555",
                cursor: done ? "pointer" : "default",
                borderRight: i < steps.length - 1 ? "1px solid rgba(255,255,255,0.25)" : "none",
                userSelect: "none",
              }}
            >
              {n}. {label}
            </div>
          );
        })}
      </div>
    );
  }

  function renderStep1() {
    return (
      <BlockStack gap="400">
        <InlineStack gap="400" align="start">
          <div style={{ flex: 1 }}>
            <Select
              label={t("step_courier")}
              value={courier}
              onChange={handleCourierChange}
              helpText={t("wizard_courier_help")}
              options={[
                ...(settings?.fanEnabled     ? [{ label: "FAN Courier", value: "fan"     }] : []),
                ...(settings?.samedayEnabled ? [{ label: "Sameday",     value: "sameday" }] : []),
                ...(settings?.cargusEnabled  ? [{ label: "Cargus",      value: "cargus"  }] : []),
                ...(settings?.glsEnabled     ? [{ label: "GLS",         value: "gls"     }] : []),
                ...(settings?.packetaEnabled ? [{ label: "Packeta",     value: "packeta" }] : []),
                ...(settings?.dpdEnabled     ? [{ label: "DPD",         value: "dpd"     }] : []),
              ]}
            />
          </div>
          <div style={{ flex: 1 }}>
            <Select
              label={loadingServices ? t("wizard_service_loading") : t("wizard_service_type")}
              value={service}
              onChange={handleServiceChange}
              disabled={loadingServices}
              helpText={t("wizard_service_help")}
              options={serviceOptions}
            />
          </div>
        </InlineStack>

        {/* ── FAN options ── */}
        {courier === "fan" && (
          <InlineStack gap="500" align="start" blockAlign="start">
            <div style={{ flex: 1 }}>
              <Text variant="bodyMd" fontWeight="semibold">{t("wizard_obs_label")}</Text>
              <div style={{ marginTop: 8 }}>
                {FAN_OBSERVATIONS.map((obs) => (
                  <div key={obs} style={{ marginBottom: 6 }}>
                    <Checkbox
                      label={obs}
                      checked={fanObservations.includes(obs)}
                      onChange={() => toggleFanObs(obs)}
                      disabled={!fanObservations.includes(obs) && fanObservations.length >= 3}
                    />
                  </div>
                ))}
                {fanObservations.length >= 3 && (
                  <Text variant="bodySm" tone="subdued">{t("wizard_obs_max")}</Text>
                )}
              </div>
            </div>
            <div style={{ flex: 1 }}>
              <Text variant="bodyMd" fontWeight="semibold">{t("wizard_options_label")}</Text>
              <div style={{ marginTop: 8 }}>
                <div style={{ marginBottom: 8 }}>
                  <Checkbox label={t("wizard_saturday")} checked={saturdayDelivery} onChange={setSaturdayDelivery} />
                </div>
                <div style={{ marginBottom: 8 }}>
                  <Checkbox label={t("wizard_open_package")} checked={openPackage} onChange={setOpenPackage}
                    helpText={t("wizard_open_package_help")} />
                </div>
                <div style={{ marginBottom: 8 }}>
                  <Checkbox label={t("wizard_swap")} checked={swapService} onChange={setSwapService} />
                </div>
              </div>
            </div>
          </InlineStack>
        )}

        {/* ── Cargus options ── */}
        {courier === "cargus" && (
          <InlineStack gap="500" align="start" blockAlign="start">
            <div style={{ flex: 1 }}>
              <Text variant="bodyMd" fontWeight="semibold">{t("wizard_reimbursement")}</Text>
              <div style={{ marginTop: 8 }}>
                <RadioButton
                  label={t("wizard_cash")}
                  checked={cargusReimbursement === "cash"}
                  id="cargus-cash"
                  name="cargusReimbursement"
                  onChange={() => setCargusReimbursement("cash")}
                />
                <RadioButton
                  label={t("wizard_account")}
                  checked={cargusReimbursement === "account"}
                  id="cargus-account"
                  name="cargusReimbursement"
                  onChange={() => setCargusReimbursement("account")}
                />
              </div>
            </div>
            <div style={{ flex: 1 }}>
              <Text variant="bodyMd" fontWeight="semibold">{t("wizard_options_label")}</Text>
              <div style={{ marginTop: 8 }}>
                <div style={{ marginBottom: 8 }}>
                  <Checkbox label={t("wizard_open_package")} checked={openPackage} onChange={setOpenPackage}
                    helpText={t("wizard_open_package_help")} />
                </div>
                <div style={{ marginBottom: 8 }}>
                  <Checkbox label={t("wizard_saturday")} checked={saturdayDelivery} onChange={setSaturdayDelivery} />
                </div>
                <div style={{ marginBottom: 8 }}>
                  <Checkbox label={t("wizard_morning")} checked={morningDelivery} onChange={setMorningDelivery} />
                </div>
                <div style={{ marginBottom: 8 }}>
                  <Checkbox label={t("wizard_swap")} checked={swapService} onChange={setSwapService} />
                </div>
              </div>
            </div>
          </InlineStack>
        )}

        {/* ── Sameday options ── */}
        {courier === "sameday" && (
          <InlineStack gap="500" align="start" blockAlign="start">
            <div style={{ flex: 1 }}>
              <Checkbox label={t("wizard_open_package")} checked={openPackage} onChange={setOpenPackage}
                helpText={t("wizard_open_package_help")} />
            </div>
            <div style={{ flex: 1 }}>
              <TextField
                label={t("wizard_insured_value")}
                type="number" value={insuredValue} onChange={setInsuredValue}
                min="0" step="1" suffix="RON"
              />
            </div>
          </InlineStack>
        )}

        {/* ── GLS options ── */}
        {courier === "gls" && (
          <InlineStack gap="400" blockAlign="start">
            <div style={{ flex: 1 }}>
              <Checkbox
                label={t("wizard_parcelshop")}
                checked={glsParcelShop}
                onChange={(checked) => {
                  setGlsParcelShop(checked);
                  setSelectedPickupPoint(null);
                  setPickupPoints([]);
                  if (checked) loadPickupPointsForCourier("gls");
                }}
              />
            </div>
            <div style={{ flex: 1 }}>
              <Checkbox label={t("wizard_saturday")} checked={saturdayDelivery} onChange={setSaturdayDelivery} />
            </div>
          </InlineStack>
        )}
      </BlockStack>
    );
  }

  function renderStep2() {
    const q = pickupSearch.toLowerCase();
    const filtered = pickupPoints.filter((p) =>
      !q || [p.name, p.city, p.county, p.address].some((f) => (f || "").toLowerCase().includes(q))
    ).slice(0, 30);

    return (
      <BlockStack gap="400">
        {/* Collect point selector */}
        {showPickup && (
          <BlockStack gap="200">
            <Text variant="headingSm" fontWeight="semibold">
              {courier === "fan"     ? "FANbox *" :
               courier === "gls"     ? "GLS ParcelShop *" :
               courier === "cargus"  ? "PUDO / Ship & Go *" :
               courier === "sameday" ? "Easybox *" : "Punct de ridicare *"}
            </Text>
            {selectedPickupPoint ? (
              <InlineStack align="space-between" blockAlign="center" gap="200">
                <BlockStack gap="050">
                  <Text variant="bodySm" fontWeight="semibold">{selectedPickupPoint.name}</Text>
                  <Text variant="bodySm" tone="subdued">{selectedPickupPoint.address}</Text>
                </BlockStack>
                <Button size="micro" onClick={() => { setSelectedPickupPoint(null); loadPickupPointsForCourier(courier); }}>
                  {t("wizard_change")}
                </Button>
              </InlineStack>
            ) : (
              <BlockStack gap="200">
                <TextField
                  labelHidden label={t("search")} placeholder={t("wizard_search_pickup")}
                  value={pickupSearch} onChange={setPickupSearch} autoComplete="off"
                />
                {loadingPickupPoints
                  ? <InlineStack align="center"><Spinner size="small" /></InlineStack>
                  : (
                    <div style={{ maxHeight: 180, overflowY: "auto", border: "1px solid #e0e0e0", borderRadius: 6 }}>
                      {filtered.length === 0
                        ? <Box padding="400"><Text tone="subdued" alignment="center">
                            {pickupPoints.length === 0
                              ? t("wizard_no_location")
                              : t("wizard_no_match")}
                          </Text></Box>
                        : filtered.map((p) => (
                          <div key={p.id}
                            role="button" tabIndex={0}
                            onClick={() => setSelectedPickupPoint(p)}
                            onKeyDown={(e) => e.key === "Enter" && setSelectedPickupPoint(p)}
                            style={{ padding: "8px 12px", cursor: "pointer", borderBottom: "1px solid #f5f5f5" }}
                            onMouseEnter={(e) => { e.currentTarget.style.background = "#f9fafb"; }}
                            onMouseLeave={(e) => { e.currentTarget.style.background = "transparent"; }}
                          >
                            <Text variant="bodySm" fontWeight="semibold">{p.name}</Text>
                            <br />
                            <Text variant="bodySm" tone="subdued">
                              {[p.city, p.county].filter(Boolean).join(", ")}{p.address ? ` — ${p.address}` : ""}
                            </Text>
                          </div>
                        ))
                      }
                    </div>
                  )
                }
              </BlockStack>
            )}
            <Divider />
          </BlockStack>
        )}

        <FormLayout>
          <FormLayout.Group>
            <TextField label={t("name_label")}  value={recipientName}    onChange={setRecipientName}    autoComplete="off" />
            <TextField label={t("email_label")} value={recipientEmail}   onChange={setRecipientEmail}   autoComplete="off" type="email" />
            <TextField label={t("phone_label")} value={recipientPhone}   onChange={setRecipientPhone}   autoComplete="off" />
          </FormLayout.Group>
          <FormLayout.Group>
            <TextField label={t("address_label")}         value={recipientAddress}        onChange={setRecipientAddress}        autoComplete="off" />
            <TextField label={t("wizard_address_details")} value={recipientAddressDetails} onChange={setRecipientAddressDetails} autoComplete="off" />
          </FormLayout.Group>
          <AddressFixHint warnings={warnings} current={{ zip: recipientZip, county: recipientCounty, city: recipientCity }}
            onApply={(f) => { if (f.zip) setRecipientZip(f.zip); if (f.county) setRecipientCounty(f.county); if (f.city) setRecipientCity(f.city); }} />
          <FormLayout.Group>
            <TextField label={t("city_label")}   value={recipientCity}   onChange={setRecipientCity}   autoComplete="off" />
            <TextField label={t("wizard_county")} value={recipientCounty} onChange={setRecipientCounty} autoComplete="off" />
          </FormLayout.Group>
          <FormLayout.Group>
            <TextField label={t("postal_code_label")} value={recipientZip}     onChange={setRecipientZip}     autoComplete="off" />
            <TextField label={t("wizard_country")}     value={recipientCountry} onChange={setRecipientCountry} autoComplete="off" />
          </FormLayout.Group>
          <TextField label={t("wizard_company")} value={companyName} onChange={setCompanyName} autoComplete="off" />
        </FormLayout>
      </BlockStack>
    );
  }

  function renderStep3() {
    return (
      <BlockStack gap="400">
        {/* Order summary */}
        <Card background="bg-surface-secondary">
          <BlockStack gap="150">
            <Text variant="bodySm" fontWeight="semibold">{order.shopifyOrderName}</Text>
            <Text variant="bodySm" tone="subdued">
              Total comandă: {order.orderTotal > 0 ? `${order.orderTotal.toFixed(2)} RON` : "—"}
            </Text>
          </BlockStack>
        </Card>

        <FormLayout>
          <FormLayout.Group>
            <TextField label={t("cod_label")} type="number" value={codAmount}
              onChange={setCodAmount} min="0" step="0.01" suffix="RON"
              helpText={t("wizard_cod_help")} />
            <TextField label={t("wizard_declared_value")} type="number" value={declaredValue}
              onChange={setDeclaredValue} min="0" step="0.01" suffix="RON"
              helpText={t("wizard_declared_help")} />
          </FormLayout.Group>
          {shipFrom?.locations?.length > 0 && (
            <BlockStack gap="100">
              <Select label="Pleacă din" value={shipFromId} onChange={setShipFromId}
                options={[{ label: "Adresa expeditorului din Setări", value: "" },
                  ...shipFrom.locations.map((l) => ({ label: `${l.name}${l.city ? `, ${l.city}` : ""}${l.isSupplier ? " (furnizor)" : ""}`, value: l.id }))]}
                helpText={shipFrom.suggestedId ? "Locația din care Shopify onorează comanda" : undefined} />
              {shipFrom.split && <Banner tone="warning">{`Produsele comenzii sunt în mai multe locații (${shipFrom.split.join(", ")}). AWB-ul pleacă dintr-una singură; pentru restul generează un AWB separat din locația respectivă.`}</Banner>}
            </BlockStack>
          )}
          <FormLayout.Group>
            <Select
              label={t("wizard_payer")}
              value={shipmentPayer}
              onChange={setShipmentPayer}
              options={[
                { label: t("wizard_payer_recipient"), value: "recipient" },
                { label: t("wizard_payer_sender"),    value: "sender"    },
              ]}
            />
            <TextField label={t("wizard_packages")} type="number" value={packageCount}
              onChange={setPackageCount} min="1" step="1" />
          </FormLayout.Group>
          <FormLayout.Group>
            <TextField label={t("weight_label")} type="number" value={weight}
              onChange={setWeight} min="0.1" step="0.1" suffix="kg" />
          </FormLayout.Group>
          <Text variant="bodyMd" fontWeight="semibold">{t("wizard_dimensions")}</Text>
          <FormLayout.Group>
            <TextField label={t("wizard_height")} type="number" value={height} onChange={setHeight} min="0" step="1" suffix="cm" />
            <TextField label={t("wizard_width")}  type="number" value={width}  onChange={setWidth}  min="0" step="1" suffix="cm" />
            <TextField label={t("wizard_length")} type="number" value={length} onChange={setLength} min="0" step="1" suffix="cm" />
          </FormLayout.Group>
        </FormLayout>
      </BlockStack>
    );
  }

  function renderStep4() {
    return <InvoiceStep setup={invoiceSetupInfo} order={order} value={invoiceOpts} onChange={setInvoiceOpts} email={recipientEmail || order.customerEmail} />;
  }

  function renderStep5() {
    return (
      <BlockStack gap="400">
        {error && <Banner tone="critical" title={t("wizard_error_title")} onDismiss={() => setError(null)}>
          <Text>{error}</Text>
        </Banner>}
        <TextField
          label={t("wizard_content_label")}
          value={observations}
          onChange={setObservations}
          multiline={4}
          placeholder={t("wizard_content_ph")}
          helpText={courier === "fan" && fanObservations.length > 0
            ? t("wizard_obs_selected", { obs: fanObservations.join(", ") })
            : undefined}
        />
        <BlockStack gap="300">
          <Checkbox
            label={t("wizard_notify")}
            checked={notifyCustomer}
            onChange={setNotifyCustomer}
            helpText={t("wizard_notify_help")}
          />
          <Checkbox
            label={t("wizard_dispatch")}
            checked={markAsDispatched}
            onChange={setMarkAsDispatched}
            helpText={t("wizard_dispatch_help")}
          />
        </BlockStack>

        {/* Summary card */}
        <Card background="bg-surface-secondary">
          <BlockStack gap="200">
            <Text variant="bodySm" fontWeight="semibold">{t("wizard_summary")}</Text>
            <Text variant="bodySm" tone="subdued">
              {t("wizard_courier_label")}: <strong>{COURIER_LABELS[courier] || courier}</strong>
              {" · "}{t("wizard_service_label")}: <strong>{serviceOptions.find((o) => o.value === service)?.label || service}</strong>
            </Text>
            <Text variant="bodySm" tone="subdued">
              {t("wizard_recipient_label")}: <strong>{recipientName}</strong> — {recipientPhone}
            </Text>
            {showPickup && selectedPickupPoint ? (
              <Text variant="bodySm" tone="subdued">
                📦 {t("pickup_short")}: <strong>{selectedPickupPoint.name}</strong>
              </Text>
            ) : (
              <Text variant="bodySm" tone="subdued">
                🚚 {recipientAddress}, {recipientCity}
              </Text>
            )}
            <Text variant="bodySm" tone="subdued">
              {t("wizard_cod_short")}: <strong>{parseFloat(codAmount) > 0 ? `${parseFloat(codAmount).toFixed(2)} RON` : t("wizard_no")}</strong>
              {" · "}{t("weight_label")}: <strong>{weight} kg</strong>
              {" · "}{t("wizard_packages_short")}: <strong>{packageCount}</strong>
            </Text>
            {invoiceSetupInfo.enabled && (
              <Text variant="bodySm" tone="subdued">
                {t("inv_summary")}: <strong>{invoiceOpts.issue ? `${t("inv_summary_yes")} (${invoiceSetupInfo.providerName})` : t("wizard_no")}</strong>
              </Text>
            )}
          </BlockStack>
        </Card>
      </BlockStack>
    );
  }

  // ── Page detail helpers ───────────────────────────────────────────────────
  function DetailRow({ label, value }) {
    return (
      <InlineStack align="space-between" blockAlign="center">
        <Text tone="subdued" variant="bodyMd">{label}</Text>
        <Text variant="bodyMd">{value || "—"}</Text>
      </InlineStack>
    );
  }

  // fetch() is authenticated by App Bridge; a new tab would have no session token
  async function downloadAwb() {
    const res = await fetch(`/api/print-awb?orderId=${order.id}`);
    if (!res.ok) { setToast((await res.text()).slice(0, 120)); return; }
    const url = URL.createObjectURL(await res.blob());
    const a = document.createElement("a");
    a.href = url; a.download = `AWB_${order.awbNumber}.pdf`;
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  const statusCfg = STATUS_CONFIG[order.awbStatus] || { tone: "default", icon: "📦" };

  return (
    <Frame>
      <Page
        title={order.shopifyOrderName}
        subtitle={`${order.customerName} · ${new Date(order.createdAt).toLocaleDateString("ro-RO", { timeZone: "Europe/Bucharest" })}`}
        backAction={{ content: t("back_orders"), onAction: () => navigate("/app/orders") }}
        primaryAction={
          !order.awbNumber
            ? { content: t("generate_awb"), onAction: openWizard, tone: "success" }
            : undefined
        }
        secondaryActions={[
          ...(order.awbNumber ? [
            { content: tracking ? t("checking_tracking") : t("update_tracking"), onAction: handleTrackAwb, loading: tracking },
            { content: t("print_awb"), onAction: downloadAwb },
            { content: t("delete_awb"), onAction: () => setDeleteOpen(true), tone: "critical" },
          ] : []),
          { content: t("view_shopify"), onAction: () => window.open(`https://${order.shop}/admin/orders/${order.shopifyOrderId}`, "_blank") },
        ]}
      >
        <Layout>
          <Layout.Section>
            <BlockStack gap="400">
              {error && !wizardOpen && (
                <Banner tone="critical" title={t("error")} onDismiss={() => setError(null)}>
                  <Text>{error}</Text>
                </Banner>
              )}

              {!order.awbNumber && warnings.length > 0 && (
                <Banner tone={warnings.some((w) => w.code === "refusals") ? "critical" : "warning"} title="Verifică înainte de AWB">
                  <BlockStack gap="100">
                    {warnings.map((w) => <Text key={w.code}>• {w.message}</Text>)}
                    <InlineStack>
                      <AddressFixButton order={order} warnings={warnings} onToast={setToast}
                        onDone={() => navigate(`/app/order-detail/${order.id}`, { replace: true })} />
                    </InlineStack>
                  </BlockStack>
                </Banner>
              )}
              {!order.awbNumber && suggestedCourier && suggestedCourier !== order.courierType && (
                <Banner tone="info" title={`Regulă de curier: ${COURIER_LABELS[suggestedCourier] || suggestedCourier}`}>
                  <Text>O regulă din Setări → Livrare &amp; verificări recomandă acest curier pentru comanda asta. Îl poți alege în asistentul AWB.</Text>
                </Banner>
              )}

              {order.awbNumber ? (
                <Banner title={`AWB: ${order.awbNumber}`} tone={order.awbStatus === "delivered" ? "success" : "info"}>
                  <Text>{t("wizard_courier_label")}: {COURIER_LABELS[order.courierType] || order.courierType}</Text>
                </Banner>
              ) : (
                <Banner title={t("awb_not_generated")} tone="warning">
                  <Text>{t("awb_not_generated_desc")}</Text>
                </Banner>
              )}

              <Card>
                <BlockStack gap="300">
                  <Text variant="headingMd" fontWeight="semibold">{t("order_details")}</Text>
                  <Divider />
                  <DetailRow label={t("shopify_order_no")} value={order.shopifyOrderName} />
                  <DetailRow label={t("awb_status_label")} value={<Badge tone={statusCfg.tone}>{statusCfg.icon} {statusCfg.key ? t(statusCfg.key) : (order.awbStatus || "")}</Badge>} />
                  <DetailRow label={t("courier_label")} value={COURIER_LABELS[order.courierType] || order.courierType} />
                  <DetailRow label={t("delivery_method_label")} value={
                    order.shippingMethod === "pickup_point"
                      ? `📦 ${t("pickup_short")} — ${order.pickupPointName || ""}`
                      : `🚚 ${t("home_delivery")}`
                  } />
                  <DetailRow label={t("cod_label")} value={order.codAmount > 0 ? `${order.codAmount.toFixed(2)} RON` : t("paid_online")} />
                  {shipFrom?.current && <DetailRow label="Expediat din" value={`${shipFrom.current.name}${shipFrom.current.isSupplier ? " (furnizor)" : ""}`} />}
                  {profit && (order.shippingCost != null || order.cogsAmount != null) && (
                    <DetailRow label="Profit estimat" value={
                      <Text as="span" tone={profit.profit < 0 ? "critical" : undefined}>
                        {`${profit.profit.toFixed(2)} RON`}
                        <Text as="span" tone="subdued">{` (vânzare ${profit.revenueNet.toFixed(2)} − produse ${profit.cogs.toFixed(2)} − transport ${(profit.shipping + profit.returnCost).toFixed(2)}${profit.paymentFee ? ` − comision ${profit.paymentFee.toFixed(2)}` : ""}${order.cogsMissing ? "; lipsesc costuri de produs" : ""})`}</Text>
                      </Text>
                    } />
                  )}
                  <DetailRow label="Confirmare client" value={
                    <InlineStack gap="200" blockAlign="center" wrap>
                      {confirmedAt
                        ? <Badge tone="success">{`Confirmată · ${new Date(confirmedAt).toLocaleDateString("ro-RO")}`}</Badge>
                        : <Badge>Neconfirmată</Badge>}
                      {order.confirmationNumber && <Text tone="subdued">{`Cod: ${order.confirmationNumber}`}</Text>}
                      <Button size="slim" onClick={toggleConfirmed} loading={confirming}>{confirmedAt ? "Anulează confirmarea" : "Marchează confirmată"}</Button>
                    </InlineStack>
                  } />
                  <DetailRow label={t("weight_label")} value={`${order.weight || 1} kg`} />
                  {order.shippingCost != null && <DetailRow label="Cost transport (curier)" value={`${order.shippingCost.toFixed(2)} RON`} />}
                  {order.codCollectedAt && <DetailRow label="Ramburs încasat" value={`${(order.codCollectedAmount ?? 0).toFixed(2)} RON · ${new Date(order.codCollectedAt).toLocaleDateString("ro-RO")}`} />}
                  {order.customerCompany && <DetailRow label="Firmă (factură)" value={`${order.customerCompany}${order.customerVatCode ? ` · ${order.customerVatCode}` : ""}`} />}
                  <DetailRow label={t("packages_label")} value={order.packageCount || 1} />
                </BlockStack>
              </Card>

              <Card>
                <BlockStack gap="300">
                  <Text variant="headingMd" fontWeight="semibold">{t("customer_section")}</Text>
                  <Divider />
                  <DetailRow label={t("name_label")}        value={order.customerName} />
                  <DetailRow label={t("phone_label")}       value={order.customerPhone} />
                  <DetailRow label={t("email_label")}       value={order.customerEmail} />
                  <DetailRow label={t("address_label")}     value={order.shippingAddress1} />
                  <DetailRow label={t("city_label")}        value={`${order.shippingCity || ""}${order.shippingCounty ? ", " + order.shippingCounty : ""}`} />
                  <DetailRow label={t("postal_code_label")} value={order.shippingZip} />
                </BlockStack>
              </Card>

              {order.shippingMethod === "pickup_point" && (
                <Card>
                  <BlockStack gap="300">
                    <Text variant="headingMd" fontWeight="semibold">{t("pickup_section")}</Text>
                    <Divider />
                    <DetailRow label={t("name_label")}       value={order.pickupPointName} />
                    <DetailRow label={t("address_label")}    value={order.pickupPointAddress} />
                    <DetailRow label={t("external_id_label")} value={order.pickupPointId} />
                  </BlockStack>
                </Card>
              )}
            </BlockStack>
          </Layout.Section>

          <Layout.Section variant="oneThird">
            {(invoiceSetupInfo.enabled || order.invoiceNumber) && (
              <Box paddingBlockEnd="400">
                <InvoiceCard setup={invoiceSetupInfo} order={order} onToast={setToast}
                  onChanged={() => navigate(`/app/order-detail/${order.id}`, { replace: true })} />
              </Box>
            )}
            <Card>
              <BlockStack gap="300">
                <InlineStack align="space-between">
                  <Text variant="headingMd" fontWeight="semibold">{t("tracking_title")}</Text>
                  {tracking && <Spinner size="small" />}
                </InlineStack>
                <Divider />
                {trackEvents.length === 0 ? (
                  <Box paddingBlock="400">
                    <Text tone="subdued" alignment="center">
                      {order.awbNumber
                        ? t("no_tracking")
                        : t("no_tracking_no_awb")}
                    </Text>
                  </Box>
                ) : (
                  <BlockStack gap="300">
                    {trackEvents.map((ev, i) => {
                      const isLatest = i === 0;
                      return (
                        <div key={i} style={{ display: "flex", gap: 12 }}>
                          <div style={{ display: "flex", flexDirection: "column", alignItems: "center" }}>
                            <div style={{
                              width: 12, height: 12, borderRadius: "50%", flexShrink: 0, marginTop: 3,
                              background: isLatest ? "#108043" : "#ddd",
                              border: isLatest ? "2px solid #108043" : "2px solid #bbb",
                            }} />
                            {i < trackEvents.length - 1 && (
                              <div style={{ width: 2, flex: 1, background: "#eee", margin: "4px 0" }} />
                            )}
                          </div>
                          <div style={{ paddingBottom: 12 }}>
                            <Text variant="bodyMd" fontWeight={isLatest ? "semibold" : "regular"}>
                              {ev.eventDesc || ev.description}
                            </Text>
                            {ev.location && <Text variant="bodySm" tone="subdued">📍 {ev.location}</Text>}
                            <Text variant="bodySm" tone="subdued">
                              {new Date(ev.eventDate).toLocaleString("ro-RO", { timeZone: "Europe/Bucharest" })}
                            </Text>
                          </div>
                        </div>
                      );
                    })}
                  </BlockStack>
                )}
              </BlockStack>
            </Card>

            {!order.awbNumber && (
              <Box paddingBlockStart="400"><RateCompare orderId={order.id} current={order.courierType} auto={settings?.autoCourierMode === "cheapest"}
                onChoose={(c) => openWizard(c)} /></Box>
            )}

            {returns.length > 0 && (
              <Box paddingBlockStart="400">
                <Card>
                  <BlockStack gap="200">
                    <Text variant="headingMd" fontWeight="semibold">Retururi</Text>
                    <Divider />
                    {returns.map((rr) => (
                      <InlineStack key={rr.id} align="space-between" blockAlign="center">
                        <Text>{new Date(rr.createdAt).toLocaleDateString("ro-RO")} · {rr.reason}</Text>
                        <Button variant="plain" url={`/app/returns?id=${rr.id}`}>{rr.status}</Button>
                      </InlineStack>
                    ))}
                  </BlockStack>
                </Card>
              </Box>
            )}

            <Box paddingBlockStart="400">
              <Card>
                <BlockStack gap="200">
                  <Text variant="headingMd" fontWeight="semibold">Istoric activitate</Text>
                  <Divider />
                  {activity.length === 0 ? (
                    <Text tone="subdued">Nicio acțiune înregistrată încă.</Text>
                  ) : activity.map((a) => (
                    <BlockStack key={a.id} gap="050">
                      <Text variant="bodySm">{a.message}</Text>
                      <Text variant="bodySm" tone="subdued">
                        {new Date(a.createdAt).toLocaleString("ro-RO", { timeZone: "Europe/Bucharest" })}{a.actor ? ` · ${a.actor === "automation" ? "automat" : a.actor}` : ""}
                      </Text>
                    </BlockStack>
                  ))}
                </BlockStack>
              </Card>
            </Box>
          </Layout.Section>
        </Layout>
      </Page>

      {/* ── Generate AWB Wizard Modal ─────────────────────────────────────── */}
      <Modal
        open={wizardOpen}
        onClose={() => setWizardOpen(false)}
        title={`${t("wizard_generate_title")} — ${order.shopifyOrderName}`}
        size="large"
      >
        <Modal.Section>
          <StepIndicator />

          {wizardStep === 1 && renderStep1()}
          {wizardStep === 2 && renderStep2()}
          {wizardStep === 3 && renderStep3()}
          {wizardStep === 4 && renderStep4()}
          {wizardStep === 5 && renderStep5()}

          {/* Navigation */}
          <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 24, paddingTop: 16, borderTop: "1px solid #e0e0e0" }}>
            {wizardStep > 1 && (
              <Button onClick={() => setWizardStep((s) => s - 1)}>{t("wizard_prev")}</Button>
            )}
            {wizardStep < 5 ? (
              <Button
                variant="primary"
                onClick={() => {
                  if (wizardStep === 2 && showPickup && !selectedPickupPoint) {
                    setError(t("wizard_error_pickup"));
                    return;
                  }
                  setError(null);
                  setWizardStep((s) => s + 1);
                }}
              >
                {t("wizard_next")}
              </Button>
            ) : (
              <Button
                variant="primary"
                tone="success"
                loading={generating}
                onClick={handleGenerateAwb}
              >
                {generating ? t("generating") : t("wizard_generate_title")}
              </Button>
            )}
          </div>
        </Modal.Section>
      </Modal>

      {/* ── Delete Confirmation ───────────────────────────────────────────── */}
      <Modal
        open={deleteOpen}
        onClose={() => setDeleteOpen(false)}
        title={t("delete_awb")}
        primaryAction={{
          content: deleting ? t("deleting_awb") : t("delete_confirm"),
          onAction: handleDeleteAwb,
          loading: deleting,
          tone: "critical",
          destructive: true,
        }}
        secondaryActions={[{ content: t("cancel"), onAction: () => setDeleteOpen(false) }]}
      >
        <Modal.Section>
          <BlockStack gap="300">
            <Text>{t("delete_question")} <strong>{order.awbNumber}</strong>?</Text>
            <Text tone="subdued">{t("wizard_delete_irreversible")}</Text>
          </BlockStack>
        </Modal.Section>
      </Modal>

      {toast && <Toast content={toast} onDismiss={() => setToast(null)} />}
    </Frame>
  );
}

export const ErrorBoundary = boundary.error;
export const headers = boundary.headers;
