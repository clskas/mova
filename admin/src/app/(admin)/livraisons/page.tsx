"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  assignDeliveryDriver,
  cancelDelivery,
  fetchDeliveries,
  fetchDriversForAssignment,
  fetchDelivery,
  fetchGpsTrace,
  formatCdf,
  formatDate,
  markDeliveryPaid,
  updateDeliveryStatus,
  type AdminDriver,
  type DeliveryOverview,
  type GpsPoint,
} from "@/lib/api";
import { useAdmin } from "@/components/AdminProvider";
import { AssignDriverPanel } from "@/components/AssignDriverPanel";
import { filterDriversForParcel, sortDriversByDuty } from "@/lib/driver-assignment";
import { ContactBlock } from "@/components/ContactActions";
import { GpsTraceMap } from "@/components/GpsTraceMap";
import { useLiveGpsTrace } from "@/hooks/useLiveGpsTrace";
import {
  BtnDanger,
  BtnPrimary,
  Card,
  ConfirmDialog,
  EmptyState,
  ErrorBanner,
  FieldLabel,
  ListMoreFooter,
  LoadingState,
  Modal,
  PageHeader,
  SelectInput,
  SearchInput,
  StatusBadge,
  TextInput,
} from "@/components/ui";

const TYPE_OPTIONS = [
  { value: "", label: "Tous les types" },
  { value: "PARCEL", label: "Colis" },
  { value: "FOOD", label: "Commandes partenaires" },
  { value: "EXPRESS", label: "Express" },
  { value: "ERRAND", label: "Courses & commissions" },
];

const DELIVERY_STATUSES = [
  { value: "PENDING", label: "En attente du partenaire" },
  { value: "RESTAURANT_CONFIRMED", label: "Acceptée (paiement / prep)" },
  { value: "READY_FOR_PICKUP", label: "Prête livreur" },
  { value: "PICKED_UP", label: "Pris en charge" },
  { value: "IN_TRANSIT", label: "En transit" },
  { value: "DELIVERED", label: "Livré" },
  { value: "CANCELLED", label: "Annulé" },
];

const ERRAND_STATUSES = [
  { value: "PENDING", label: "En attente coursier" },
  { value: "ASSIGNED", label: "Coursier assigné" },
  { value: "IN_PROGRESS", label: "Courses en cours" },
  { value: "COMPLETED", label: "Terminé" },
  { value: "CANCELLED", label: "Annulé" },
];

const PAID_OPTION = { value: "PAID", label: "Payé" };

/** Rows per « Charger plus » step, and the most the list shows (then narrow the dates). */
const LIST_STEP = 50;
const LIST_MAX = 200;

const FILTER_STATUSES = [
  { value: "", label: "Tous les statuts" },
  ...DELIVERY_STATUSES,
  ...ERRAND_STATUSES.filter((s) => !DELIVERY_STATUSES.some((d) => d.value === s.value)),
];

function deliveryTypeLabel(type?: string) {
  if (type === "FOOD") return "Commande partenaire";
  return TYPE_OPTIONS.find((o) => o.value && o.value === type)?.label ?? type ?? "—";
}

export default function LivraisonsPage() {
  const { canWrite, role } = useAdmin();
  const readOnly = !canWrite("livraisons");
  const isOpsAdmin = role === "SUPER_ADMIN" || role === "ADMIN";
  const canAssign = isOpsAdmin && canWrite("livraisons");
  const [deliveries, setDeliveries] = useState<DeliveryOverview[]>([]);
  const [drivers, setDrivers] = useState<AdminDriver[]>([]);
  const [status, setStatus] = useState("");
  const [type, setType] = useState("");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [search, setSearch] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [limit, setLimit] = useState(LIST_STEP);
  const [loading, setLoading] = useState(true);
  /** Only the latest request may fill the table (a refresh can end after a filter change). */
  const loadSeq = useRef(0);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<DeliveryOverview | null>(null);
  const [newStatus, setNewStatus] = useState("");
  const [assignDriverId, setAssignDriverId] = useState("");
  const [assigningId, setAssigningId] = useState<string | null>(null);
  const [rowAssign, setRowAssign] = useState<Record<string, string>>({});
  const [cancelTarget, setCancelTarget] = useState<DeliveryOverview | null>(null);
  const [saving, setSaving] = useState(false);
  const [deliveryDetail, setDeliveryDetail] = useState<DeliveryOverview | null>(null);
  const [gpsTrace, setGpsTrace] = useState<GpsPoint[]>([]);

  const deliveryActive =
    !!selected?.status && !["DELIVERED", "COMPLETED", "CANCELLED"].includes(selected.status);
  const { points: liveTrace, livePosition, socketLive } = useLiveGpsTrace({
    type: "delivery",
    id: selected?.id,
    active: deliveryActive,
    seed: gpsTrace,
  });

  useEffect(() => {
    if (!selected?.id) {
      setDeliveryDetail(null);
      setGpsTrace([]);
      return;
    }
    let cancelled = false;
    const traceType = selected.type === "ERRAND" ? "errand" : "delivery";
    const loadTrace = async () => {
      try {
        const [detail, trace] = await Promise.all([
          fetchDelivery(selected.id),
          fetchGpsTrace(traceType, selected.id).catch(() => ({ points: [] as GpsPoint[] })),
        ]);
        if (!cancelled) {
          setDeliveryDetail(detail);
          const tracePoints = trace.points ?? (Array.isArray(detail.gpsTrace) ? detail.gpsTrace : []);
          setGpsTrace(tracePoints);
        }
      } catch {
        if (!cancelled) {
          setDeliveryDetail(selected);
          setGpsTrace([]);
        }
      }
    };
    loadTrace();
    const timer = deliveryActive ? setInterval(loadTrace, 15000) : undefined;
    return () => {
      cancelled = true;
      if (timer) clearInterval(timer);
    };
  }, [selected?.id, selected?.status, selected?.type]);

  // Silent: the 15 s refresh keeps the table on screen instead of flashing the loading state.
  const load = useCallback(async (silent = false) => {
    const seq = ++loadSeq.current;
    if (!silent) {
      setLoading(true);
      setError(null);
    }
    try {
      const [data, driverList] = await Promise.all([
        fetchDeliveries({
          status: status || undefined,
          type: type || undefined,
          from: dateFrom || undefined,
          to: dateTo || undefined,
          search: searchQuery || undefined,
          take: limit,
        }),
        fetchDriversForAssignment(),
      ]);
      if (seq !== loadSeq.current) return;
      setDeliveries(data);
      setDrivers(driverList);
      setError(null);
    } catch (e) {
      if (seq !== loadSeq.current) return;
      setError(e instanceof Error ? e.message : "Erreur de chargement");
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }, [status, type, dateFrom, dateTo, searchQuery, limit]);

  // A new filter starts again from the first rows.
  useEffect(() => {
    setLimit(LIST_STEP);
  }, [status, type, dateFrom, dateTo, searchQuery]);

  function applySearch() {
    setSearchQuery(search.trim());
  }

  useEffect(() => { load(); }, [load]);

  useEffect(() => {
    const timer = setInterval(() => {
      if (!loading && !saving) load(true);
    }, 15000);
    return () => clearInterval(timer);
  }, [load, loading, saving]);

  // ?id=<livraison> (links from Litiges / Fraude): open that delivery directly.
  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get("id");
    if (!id) return;
    fetchDelivery(id)
      .then((d) => openDetail(d))
      .catch(() => setError("Livraison introuvable"));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function openDetail(d: DeliveryOverview) {
    setSelected(d);
    setNewStatus(d.status ?? "PENDING");
    setAssignDriverId(d.driverId ?? "");
  }

  const canCancel = (s?: string, type?: string) =>
    s && (type === "ERRAND"
      ? !["COMPLETED", "CANCELLED"].includes(s)
      : !["DELIVERED", "CANCELLED"].includes(s));

  async function doCancel() {
    if (!cancelTarget) return;
    setSaving(true);
    setError(null);
    try {
      await cancelDelivery(cancelTarget.id, "Annulé par administrateur");
      setCancelTarget(null);
      setSelected(null);
      await load(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Échec de l'annulation");
    } finally {
      setSaving(false);
    }
  }

  async function saveStatus() {
    if (!selected || !newStatus) return;
    if (newStatus === "PAID") {
      if (!isOpsAdmin) return;
      setSaving(true);
      setError(null);
      try {
        const terminal = selected.type === "ERRAND" ? "COMPLETED" : "DELIVERED";
        if (selected.status !== terminal) {
          await updateDeliveryStatus(selected.id, terminal);
        }
        await markDeliveryPaid(selected.id, selected.type);
        setSelected(null);
        await load(true);
      } catch (e) {
        setError(e instanceof Error ? e.message : "Échec du marquage payé");
      } finally {
        setSaving(false);
      }
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await updateDeliveryStatus(selected.id, newStatus);
      setSelected(null);
      await load(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Échec de la mise à jour");
    } finally {
      setSaving(false);
    }
  }

  async function assignDriver(recordId: string, driverId: string) {
    if (!driverId) return;
    setAssigningId(recordId);
    setError(null);
    try {
      await assignDeliveryDriver(recordId, driverId);
      setSelected(null);
      await load(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Échec assignation chauffeur");
    } finally {
      setAssigningId(null);
    }
  }

  const canAssignRecord = (d: DeliveryOverview) => {
    if (!canAssign) return false;
    if (d.type === "ERRAND") return !["COMPLETED", "CANCELLED"].includes(d.status ?? "");
    return !["DELIVERED", "CANCELLED"].includes(d.status ?? "");
  };

  const assignableDrivers = sortDriversByDuty(
    selected ? filterDriversForParcel(drivers, selected.weightCategory) : drivers,
  );

  async function saveAssignment() {
    if (!selected || !assignDriverId) return;
    setSaving(true);
    await assignDriver(selected.id, assignDriverId);
    setSaving(false);
  }

  return (
    <div className="max-w-6xl mx-auto">
      <PageHeader title="Livraisons" subtitle="Colis, repas, express et courses & commissions" />
      {readOnly && (
        <p className="text-sm text-amber-700 bg-amber-50 border border-amber-200 rounded-xl px-4 py-2 mb-4">
          Accès lecture seule pour votre rôle.
        </p>
      )}
      {error && <ErrorBanner message={error} onRetry={() => void load()} />}
      <div className="flex flex-wrap gap-3 mb-4 items-end">
        <div className="w-44">
          <FieldLabel>Type</FieldLabel>
          <SelectInput value={type} onChange={setType} options={TYPE_OPTIONS} />
        </div>
        <div className="w-52">
          <FieldLabel>Statut</FieldLabel>
          <SelectInput value={status} onChange={setStatus} options={FILTER_STATUSES} />
        </div>
        <div className="w-40">
          <FieldLabel>Du</FieldLabel>
          <TextInput type="date" value={dateFrom} onChange={setDateFrom} />
        </div>
        <div className="w-40">
          <FieldLabel>Au</FieldLabel>
          <TextInput type="date" value={dateTo} onChange={setDateTo} />
        </div>
        <div className="flex-1 min-w-[14rem]">
          <FieldLabel>Recherche</FieldLabel>
          <SearchInput
            value={search}
            onChange={setSearch}
            placeholder="ID, adresse, restaurant, client ou coursier…"
          />
        </div>
        <BtnPrimary onClick={applySearch}>Rechercher</BtnPrimary>
      </div>
      {loading ? (
        <LoadingState />
      ) : deliveries.length === 0 ? (
        <EmptyState message="Aucune livraison trouvée" />
      ) : (
        <Card className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b text-left text-gray-500">
                <th className="p-3">Type</th>
                <th className="p-3">Trajet / Partenaire</th>
                <th className="p-3">Statut</th>
                <th className="p-3">Paiement</th>
                <th className="p-3">Coursier</th>
                <th className="p-3">Assigner</th>
                <th className="p-3">Prix</th>
                <th className="p-3">Date</th>
                <th className="p-3"></th>
              </tr>
            </thead>
            <tbody>
              {deliveries.map((d) => (
                <tr key={d.id} className="border-b hover:bg-gray-50">
                  <td className="p-3">{deliveryTypeLabel(d.type)}</td>
                  <td className="p-3">
                    {d.type === "FOOD"
                      ? d.restaurantName
                      : d.type === "ERRAND"
                        ? `${d.pickupAddress ?? "—"} → ${d.dropoffAddress ?? "—"}${d.description ? ` · ${d.description}` : ""}`
                        : `${d.pickupAddress ?? "—"} → ${d.dropoffAddress ?? "—"}`}
                  </td>
                  <td className="p-3"><StatusBadge status={d.status} /></td>
                  <td className="p-3 whitespace-nowrap">
                    <PaymentCell isPaid={d.isPaid} status={d.paymentStatus} method={d.paymentMethod} />
                  </td>
                  <td className="p-3">{d.driverName ?? (d.driverId ? "Assigné" : "—")}</td>
                  <td className="p-3">
                    {canAssignRecord(d) ? (
                      <AssignDriverPanel
                        compact
                        drivers={sortDriversByDuty(filterDriversForParcel(drivers, d.weightCategory))}
                        value={rowAssign[d.id] ?? d.driverId ?? ""}
                        onChange={(id) => setRowAssign((prev) => ({ ...prev, [d.id]: id }))}
                        onAssign={() => assignDriver(d.id, rowAssign[d.id] ?? "")}
                        currentDriverId={d.driverId}
                        saving={assigningId === d.id}
                        disabled={readOnly}
                      />
                    ) : (
                      "—"
                    )}
                  </td>
                  <td className="p-3 text-[#6C63FF]">{formatCdf(d.priceCdf)}</td>
                  <td className="p-3 text-gray-500">{d.createdAt ? formatDate(d.createdAt) : "—"}</td>
                  <td className="p-3">
                    <button type="button" onClick={() => openDetail(d)} className="text-[#6C63FF] hover:underline">
                      Gérer
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <ListMoreFooter shown={deliveries.length} limit={limit} onMore={() => setLimit((l) => Math.min(LIST_MAX, l + LIST_STEP))} />
        </Card>
      )}

      <Modal open={!!selected} onClose={() => setSelected(null)} title="Gérer livraison">
        {selected && (
          <div className="space-y-3 text-sm">
            <p><span className="text-gray-500">ID:</span> {selected.id}</p>
            <p><span className="text-gray-500">Type:</span> {deliveryTypeLabel(selected.type)}</p>
            {selected.createdAt && (
              <p><span className="text-gray-500">Commandée le:</span> {formatDate(selected.createdAt)}</p>
            )}
            {selected.type === "FOOD" && selected.restaurantName && (
              <p><span className="text-gray-500">Partenaire:</span> {selected.restaurantName}</p>
            )}
            {selected.dropoffAddress && (
              <p><span className="text-gray-500">Adresse de livraison:</span> {selected.dropoffAddress}</p>
            )}
            {selected.type === "ERRAND" && selected.description && (
              <p><span className="text-gray-500">Articles:</span> {selected.description}</p>
            )}
            <p><span className="text-gray-500">Statut actuel:</span> <StatusBadge status={selected.status} /></p>
            <p>
              <span className="text-gray-500">Paiement:</span>{" "}
              <PaymentCell isPaid={selected.isPaid} status={selected.paymentStatus} method={selected.paymentMethod} />
            </p>
            {selected.type === "ERRAND" && <ErrandReceiptBlock detail={deliveryDetail ?? selected} />}
            <PickupProof d={deliveryDetail ?? selected} />
            <StepHistory events={deliveryDetail?.id === selected.id ? deliveryDetail.events : undefined} />
            <ContactBlock
              title="Client"
              name={selected.passengerName || "Nom non renseigné"}
              phone={selected.passengerPhone}
              email={selected.passengerEmail}
            />
            {(selected.driverId || selected.driverName) && (
              <ContactBlock
                title="Coursier assigné"
                name={selected.driverName || "Nom non renseigné"}
                phone={selected.driverPhone}
                email={selected.driverEmail}
              />
            )}
            <GpsTraceMap
              title="Trace GPS du coursier"
              points={deliveryActive ? liveTrace : gpsTrace}
              livePosition={deliveryActive ? livePosition : null}
              pickup={
                deliveryDetail?.pickupLat != null && deliveryDetail?.pickupLng != null
                  ? { lat: deliveryDetail.pickupLat, lng: deliveryDetail.pickupLng }
                  : null
              }
              dropoff={
                deliveryDetail?.dropoffLat != null && deliveryDetail?.dropoffLng != null
                  ? { lat: deliveryDetail.dropoffLat, lng: deliveryDetail.dropoffLng }
                  : null
              }
              pickupLabel={selected.pickupAddress ?? deliveryDetail?.pickupAddress}
              dropoffLabel={selected.dropoffAddress ?? deliveryDetail?.dropoffAddress}
              live={deliveryActive}
            />
            {deliveryActive && (
              <p className="text-xs text-gray-500">
                {socketLive
                  ? "Suivi WebSocket actif — position mise à jour en direct."
                  : "Connexion temps réel en cours… actualisation HTTP toutes les 15 s."}
              </p>
            )}
            {canAssignRecord(selected) && (
              <AssignDriverPanel
                drivers={assignableDrivers}
                value={assignDriverId}
                onChange={setAssignDriverId}
                onAssign={saveAssignment}
                disabled={readOnly}
                saving={saving || assigningId === selected.id}
                currentDriverId={selected.driverId ?? undefined}
                title="Assigner un livreur"
                fieldLabel="Livreur SENGA (KYC approuvé)"
                hint="L'assignation enregistre le livreur sur cette livraison (Admin / Super admin uniquement)."
              />
            )}
            {canAssignRecord(selected) && (
              <p className="text-xs text-gray-500">
                {selected.type === "ERRAND"
                  ? "L'assignation enregistre le chauffeur et passe le statut à « Coursier assigné ». La mission apparaît alors dans l'app chauffeur."
                  : "L'assignation enregistre le coursier sur cette livraison. Colis moyen/grand : voiture ou utilitaire requis."}
              </p>
            )}
            {!readOnly && (
              <>
                <FieldLabel>Nouveau statut</FieldLabel>
                <SelectInput
                  value={newStatus}
                  onChange={setNewStatus}
                  options={[
                    ...(selected.type === "ERRAND" ? ERRAND_STATUSES : DELIVERY_STATUSES).map((s) => ({
                      value: s.value,
                      label: s.label,
                    })),
                    ...(isOpsAdmin ? [PAID_OPTION] : []),
                  ]}
                />
                {newStatus === "PAID" && (
                  <p className="text-xs text-gray-500">
                    « Payé » confirme le paiement (Admin / Super admin uniquement). La livraison sera d&apos;abord
                    passée en terminé / livré si besoin.
                  </p>
                )}
                <button
                  type="button"
                  onClick={saveStatus}
                  disabled={
                    saving ||
                    (newStatus === "PAID"
                      ? selected.isPaid === true
                      : newStatus === selected.status)
                  }
                  className="w-full bg-[#6C63FF] text-white rounded-xl py-2 font-medium disabled:opacity-50"
                >
                  {saving ? "Enregistrement…" : "Mettre à jour le statut"}
                </button>
                {canCancel(selected.status, selected.type) && (
                  <BtnDanger onClick={() => setCancelTarget(selected)}>Annuler la livraison</BtnDanger>
                )}
              </>
            )}
          </div>
        )}
      </Modal>

      <ConfirmDialog
        open={!!cancelTarget}
        onClose={() => setCancelTarget(null)}
        onConfirm={doCancel}
        title="Annuler la livraison"
        message="Confirmer l'annulation de cette livraison ?"
        confirmLabel="Annuler la livraison"
        danger
        loading={saving}
      />
    </div>
  );
}

const RECEIPT_VERDICT_STYLE: Record<string, { label: string; className: string }> = {
  OK: { label: "Ticket conforme", className: "bg-green-50 text-green-800 border-green-200" },
  A_VERIFIER: { label: "Ticket à vérifier", className: "bg-amber-50 text-amber-800 border-amber-200" },
  ECART: { label: "Écart sur le ticket", className: "bg-red-50 text-red-800 border-red-200" },
};

/** Proof photo of the purchases and Claude's reading of the receipt (indicative, never blocks payment). */
function ErrandReceiptBlock({ detail }: { detail: DeliveryOverview }) {
  const check = detail.receiptCheck;
  const style = check?.verdict ? RECEIPT_VERDICT_STYLE[check.verdict] : undefined;
  if (!detail.proofPhotoUrl && !check) return null;
  return (
    <div className="rounded border border-gray-200 p-2 space-y-1">
      <p className="font-medium">Ticket d&apos;achat</p>
      {detail.proofPhotoUrl && (
        <a href={detail.proofPhotoUrl} target="_blank" rel="noreferrer" className="text-blue-600 underline">
          Voir la photo du ticket
        </a>
      )}
      <p className="text-gray-600">
        Déclaré par le coursier : {detail.purchaseTotalCdf != null ? `${detail.purchaseTotalCdf} FC` : "—"}
        {detail.budgetCdf ? ` · Budget client : ${detail.budgetCdf} FC` : ""}
      </p>
      {check ? (
        <div className={`rounded border px-2 py-1 ${style?.className ?? "bg-gray-50 border-gray-200"}`}>
          <p className="font-medium">
            IA : {style?.label ?? check.verdict} {check.totalCdf != null ? `— total lu ${check.totalCdf} FC` : ""}
          </p>
          {check.merchant && <p>Commerçant : {check.merchant}{check.date ? ` (${check.date})` : ""}</p>}
          {(check.reasons ?? []).map((r) => <p key={r}>• {r}</p>)}
          {check.notes && <p className="text-xs opacity-80">{check.notes}</p>}
        </div>
      ) : (
        <p className="text-xs text-gray-500">Lecture IA du ticket pas encore disponible.</p>
      )}
    </div>
  );
}

const PAYMENT_METHOD_LABELS: Record<string, string> = {
  CASH: "Espèces",
  WALLET: "Portefeuille",
  ORANGE_MONEY: "Orange Money",
  MPESA: "M-Pesa",
  AIRTEL_MONEY: "Airtel Money",
  AFRIMONEY: "Afrimoney",
};

/** « Payé » / « En attente » / « Non payé », with the payment method. */
function PaymentCell({ isPaid, status, method }: { isPaid?: boolean; status?: string | null; method?: string | null }) {
  const m = method ? (PAYMENT_METHOD_LABELS[method.toUpperCase()] ?? method) : null;
  if (isPaid) {
    return (
      <span className="inline-flex items-center gap-1">
        <StatusBadge status="PAID" />
        {m && <span className="text-xs text-gray-500">{m}</span>}
      </span>
    );
  }
  if (status === "PENDING") {
    return <span className="text-xs text-orange-600">En attente{m ? ` · ${m}` : ""}</span>;
  }
  if (status === "REFUNDED") return <span className="text-xs text-gray-500">Remboursé</span>;
  return <span className="text-xs text-gray-400">Non payé</span>;
}

const STEP_LABELS: Record<string, string> = {
  CREATED: "Commande créée",
  EXPRESS_CREATED: "Commande créée",
  ORDER_PLACED: "Commande passée",
  RESTAURANT_CONFIRMED: "Acceptée par le partenaire",
  READY_FOR_PICKUP: "Prête",
  ASSIGNED: "Livreur assigné",
  DRIVER_REJECTED: "Refusée par un livreur",
  PICKED_UP: "Remise au livreur",
  PICKUP_CONFIRMED_LATE: "Remise confirmée après coup par le partenaire",
  RESTAURANT_CREDITED: "Partenaire crédité",
  IN_TRANSIT: "En route vers le client",
  UNREACHABLE: "Client injoignable",
  RETURN_TO_SENDER: "Retour à l’expéditeur",
  PIN_TIMEOUT_FROZEN: "Bloquée : code du client non saisi à temps",
  DELIVERED: "Livrée",
  CANCELLED: "Annulée",
};

/** What happened and when, oldest first. Technical events without a label stay hidden. */
function StepHistory({ events }: { events?: { event: string; createdAt: string }[] }) {
  const steps = (events ?? []).filter((e) => STEP_LABELS[e.event]);
  if (steps.length === 0) return null;
  return (
    <div className="rounded-xl border border-gray-100 bg-gray-50/80 p-3">
      <p className="text-xs font-semibold uppercase tracking-wide text-gray-500 mb-2">Étapes</p>
      <ul className="space-y-1">
        {steps.map((e, i) => (
          <li key={`${e.event}-${i}`} className="flex flex-wrap justify-between gap-x-4">
            <span>{STEP_LABELS[e.event]}</span>
            <span className="text-gray-500">{formatDate(e.createdAt)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Who proved that the partner gave the order to the courier. */
function PickupProof({ d }: { d: DeliveryOverview }) {
  if (d.pickupPending) {
    return (
      <p className="rounded-xl bg-amber-50 border border-amber-200 text-amber-900 px-3 py-2">
        Remise au livreur : pas encore confirmée. En cas de blocage, vérifiez avec les deux, puis mettez le statut
        « Pris en charge » : le partenaire sera crédité.
      </p>
    );
  }
  if (!d.pickupConfirmedBy) {
    // Normal case, not an alert: only the recent driver app shows a pickup code.
    if (d.type !== "FOOD" || !["PICKED_UP", "IN_TRANSIT", "DELIVERED"].includes(d.status ?? "")) return null;
    return (
      <p>
        <span className="text-gray-500">Remise au livreur :</span> sans code de retrait (ancienne application, livreur du
        partenaire ou assignation par l’admin). L’heure de remise n’est pas connue.
      </p>
    );
  }
  const who =
    d.pickupConfirmedBy === "PARTNER"
      ? "confirmée par le partenaire avec le code du livreur"
      : d.pickupConfirmedBy === "ADMIN"
        ? "confirmée par un administrateur"
        : "déclarée par le livreur seul (sans code du partenaire)";
  return (
    <p>
      <span className="text-gray-500">Remise au livreur :</span> {who}
      {d.pickedUpAt ? ` — ${formatDate(d.pickedUpAt)}` : ""}
    </p>
  );
}
