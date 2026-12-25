"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  apiFetch,
  assignRideDriver,
  cancelRide,
  fetchDriversForAssignment,
  fetchGpsTrace,
  fetchRide,
  formatCdf,
  formatDate,
  markRidePaid,
  MOVA_CITIES,
  updateRideStatus,
  type AdminDriver,
  type GpsPoint,
  type RideOverview,
} from "@/lib/api";
import { useAdmin } from "@/components/AdminProvider";
import { AssignDriverPanel } from "@/components/AssignDriverPanel";
import { sortDriversByDuty } from "@/lib/driver-assignment";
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
  StatusBadge,
  TextInput,
} from "@/components/ui";

const STATUSES = [
  { value: "", label: "Tous les statuts" },
  { value: "REQUESTED", label: "Demandée" },
  { value: "SEARCHING", label: "Recherche" },
  { value: "ACCEPTED", label: "Acceptée" },
  { value: "DRIVER_ARRIVED", label: "Chauffeur arrivé" },
  { value: "IN_PROGRESS", label: "En cours" },
  { value: "COMPLETED", label: "Terminée" },
  { value: "CANCELLED", label: "Annulée" },
];

/** Rows per « Charger plus » step, and the most the list shows (then narrow the dates). */
const LIST_STEP = 50;

type RidesSummary = {
  completedCount: number;
  completedAmountCdf: number;
  paidCount: number;
  paidAmountCdf: number;
  truncated?: boolean;
  paymentStatusUnavailable?: boolean;
};
const LIST_MAX = 200;

const RIDE_STATUS_OPTIONS = [
  { value: "REQUESTED", label: "Demandée" },
  { value: "SEARCHING", label: "Recherche" },
  { value: "ACCEPTED", label: "Acceptée" },
  { value: "DRIVER_ARRIVED", label: "Chauffeur arrivé" },
  { value: "IN_PROGRESS", label: "En cours" },
  { value: "COMPLETED", label: "Terminée" },
  { value: "CANCELLED", label: "Annulée" },
];

export default function CoursesPage() {
  const { canWrite, role, user } = useAdmin();
  const readOnly = !canWrite("courses");
  const isOpsAdmin = role === "SUPER_ADMIN" || role === "ADMIN";
  const canFilterCity = isOpsAdmin;
  const [rides, setRides] = useState<RideOverview[]>([]);
  const [drivers, setDrivers] = useState<AdminDriver[]>([]);
  const [status, setStatus] = useState("");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [cityFilter, setCityFilter] = useState("");
  const [summary, setSummary] = useState<RidesSummary | null>(null);
  // CITY_ADMIN : le serveur impose déjà sa ville ; ce filtre sert aux admins nationaux.
  const scopedCity = canFilterCity ? cityFilter.trim() : "";
  const [limit, setLimit] = useState(LIST_STEP);
  const [loading, setLoading] = useState(true);
  /** Only the latest request may fill the table (a refresh can end after a filter change). */
  const loadSeq = useRef(0);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<RideOverview | null>(null);
  const [cancelTarget, setCancelTarget] = useState<RideOverview | null>(null);
  const [newStatus, setNewStatus] = useState("");
  const [assignDriverId, setAssignDriverId] = useState("");
  const [saving, setSaving] = useState(false);
  const [rideDetail, setRideDetail] = useState<RideOverview | null>(null);
  const [gpsTrace, setGpsTrace] = useState<GpsPoint[]>([]);

  const rideActive = !!selected?.status && !["COMPLETED", "CANCELLED"].includes(selected.status);
  const { points: liveTrace, livePosition, socketLive } = useLiveGpsTrace({
    type: "ride",
    id: selected?.id,
    active: rideActive,
    seed: gpsTrace,
  });

  const statusOptions = useMemo(() => {
    if (!isOpsAdmin) return RIDE_STATUS_OPTIONS;
    return [...RIDE_STATUS_OPTIONS, { value: "PAID", label: "Payé" }];
  }, [isOpsAdmin]);

  useEffect(() => {
    if (!selected?.id) {
      setRideDetail(null);
      setGpsTrace([]);
      return;
    }
    let cancelled = false;
    const loadTrace = async () => {
      try {
        const [detail, trace] = await Promise.all([
          fetchRide(selected.id),
          fetchGpsTrace("ride", selected.id).catch(() => ({ points: [] as GpsPoint[] })),
        ]);
        if (!cancelled) {
          setRideDetail(detail);
          setSelected((prev) => (prev ? { ...prev, ...detail, id: prev.id } : prev));
          const tracePoints = trace.points ?? (Array.isArray(detail.gpsTrace) ? detail.gpsTrace : []);
          setGpsTrace(tracePoints);
        }
      } catch {
        if (!cancelled) {
          setRideDetail(selected);
          setGpsTrace([]);
        }
      }
    };
    loadTrace();
    const timer = rideActive ? setInterval(loadTrace, 15000) : undefined;
    return () => {
      cancelled = true;
      if (timer) clearInterval(timer);
    };
  }, [selected?.id, rideActive]);

  // Silent: the 15 s refresh keeps the table on screen instead of flashing the loading state.
  const load = useCallback(async (silent = false) => {
    const seq = ++loadSeq.current;
    if (!silent) {
      setLoading(true);
      setError(null);
    }
    try {
      const params = new URLSearchParams();
      if (status) params.set("status", status);
      if (dateFrom) params.set("from", dateFrom);
      if (dateTo) params.set("to", dateTo);
      if (scopedCity) params.set("city", scopedCity);
      params.set("take", String(limit));
      const sumParams = new URLSearchParams();
      if (dateFrom) sumParams.set("from", dateFrom);
      if (dateTo) sumParams.set("to", dateTo);
      if (scopedCity) sumParams.set("city", scopedCity);
      apiFetch<RidesSummary>(`/api/admin/rides/summary?${sumParams}`)
        .then((s) => { if (seq === loadSeq.current) setSummary(s); })
        .catch(() => { if (seq === loadSeq.current && !silent) setSummary(null); });
      const [data, driverList] = await Promise.all([
        apiFetch<RideOverview[]>(`/api/admin/rides?${params}`),
        isOpsAdmin ? fetchDriversForAssignment().catch(() => [] as AdminDriver[]) : Promise.resolve([] as AdminDriver[]),
      ]);
      if (seq !== loadSeq.current) return;
      setRides(Array.isArray(data) ? data : []);
      setDrivers(driverList);
      setError(null);
    } catch (e) {
      if (seq !== loadSeq.current) return;
      setError(e instanceof Error ? e.message : "Erreur de chargement");
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }, [status, dateFrom, dateTo, scopedCity, isOpsAdmin, limit]);

  // A new filter starts again from the first rows.
  useEffect(() => {
    setLimit(LIST_STEP);
  }, [status, dateFrom, dateTo, scopedCity]);

  useEffect(() => { load(); }, [load]);

  // ?id=<course> (links from Litiges / Fraude): open that course directly.
  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get("id");
    if (!id) return;
    fetchRide(id)
      .then((r) => {
        setSelected(r);
        setNewStatus(r.isPaid ? "PAID" : (r.status ?? ""));
        setAssignDriverId(r.driverId ?? "");
      })
      .catch(() => setError("Course introuvable"));
  }, []);

  useEffect(() => {
    const timer = setInterval(() => {
      if (!loading && !saving) load(true);
    }, 15000);
    return () => clearInterval(timer);
  }, [load, loading, saving]);

  async function saveStatus() {
    if (!selected || !newStatus) return;
    if (newStatus === "PAID") {
      if (!isOpsAdmin) return;
      setSaving(true);
      setError(null);
      try {
        if (selected.status !== "COMPLETED") {
          await updateRideStatus(selected.id, "COMPLETED");
        }
        await markRidePaid(selected.id);
        setSelected(null);
        load(true);
      } catch (e) {
        setError(e instanceof Error ? e.message : "Échec du marquage payé");
      } finally {
        setSaving(false);
      }
      return;
    }
    if (newStatus === selected.status) return;
    setSaving(true);
    setError(null);
    try {
      await updateRideStatus(selected.id, newStatus);
      setSelected(null);
      load(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Échec de la mise à jour");
    } finally {
      setSaving(false);
    }
  }

  async function saveAssignment() {
    if (!selected || !assignDriverId || !isOpsAdmin) return;
    setSaving(true);
    setError(null);
    try {
      await assignRideDriver(selected.id, assignDriverId);
      setSelected(null);
      await load(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Échec de l'assignation");
    } finally {
      setSaving(false);
    }
  }

  async function doCancel() {
    if (!cancelTarget) return;
    setSaving(true);
    try {
      await cancelRide(cancelTarget.id, "Annulé par administrateur");
      setCancelTarget(null);
      setSelected(null);
      load(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Échec de l'annulation");
    } finally {
      setSaving(false);
    }
  }

  const canCancel = (s?: string) => s && !["COMPLETED", "CANCELLED"].includes(s);
  const canAssignRide = (r: RideOverview) =>
    isOpsAdmin && !!r.status && !["COMPLETED", "CANCELLED"].includes(r.status);
  const assignableDrivers = sortDriversByDuty(drivers);
  const detail = rideDetail ?? selected;
  const alreadyPaid = detail?.isPaid === true;
  /** Badge: déjà payé ou sélection « Payé » en cours (aperçu). */
  const paid = alreadyPaid || newStatus === "PAID";

  return (
    <div className="max-w-6xl mx-auto">
      <PageHeader title="Courses taxi" subtitle="Liste et gestion des courses en temps réel" />
      {error && <div className="mb-4"><ErrorBanner message={error} onRetry={() => void load()} /></div>}
      <div className="flex flex-wrap gap-3 mb-4">
        <div className="w-44">
          <FieldLabel>Statut</FieldLabel>
          <SelectInput value={status} onChange={setStatus} options={STATUSES} />
        </div>
        <div className="w-40">
          <FieldLabel>Du</FieldLabel>
          <TextInput type="date" value={dateFrom} onChange={setDateFrom} />
        </div>
        <div className="w-40">
          <FieldLabel>Au</FieldLabel>
          <TextInput type="date" value={dateTo} onChange={setDateTo} />
        </div>
        {canFilterCity ? (
          <div className="w-44">
            <FieldLabel>Ville</FieldLabel>
            <SelectInput
              value={cityFilter}
              onChange={setCityFilter}
              options={[
                { value: "", label: "Toutes les villes" },
                ...MOVA_CITIES.map((c) => ({ value: c, label: c })),
              ]}
            />
          </div>
        ) : role === "CITY_ADMIN" && user?.managedCity ? (
          <div className="self-end pb-2 text-sm text-gray-500">Ville : {user.managedCity}</div>
        ) : null}
      </div>
      {summary && (
        <Card className="mb-4 p-4">
          <div className="flex flex-wrap items-baseline gap-x-8 gap-y-2">
            <div>
              <p className="text-xs text-gray-500">Courses terminées et payées</p>
              <p className="text-2xl font-semibold text-emerald-700">{formatCdf(summary.paidAmountCdf)}</p>
              <p className="text-xs text-gray-500">
                {summary.paidCount} course{summary.paidCount > 1 ? "s" : ""}
              </p>
            </div>
            <div>
              <p className="text-xs text-gray-500">Toutes les courses terminées</p>
              <p className="text-lg font-medium">{formatCdf(summary.completedAmountCdf)}</p>
              <p className="text-xs text-gray-500">
                {summary.completedCount} course{summary.completedCount > 1 ? "s" : ""}
                {summary.completedCount > summary.paidCount &&
                  ` · dont ${summary.completedCount - summary.paidCount} non payée${summary.completedCount - summary.paidCount > 1 ? "s" : ""}`}
              </p>
            </div>
          </div>
          <p className="mt-2 text-xs text-gray-400">
            Selon les dates et la ville choisies (le filtre Statut ne change pas ces totaux).
            {summary.truncated && " Calcul limité aux 5 000 courses terminées les plus récentes : réduisez la période."}
          </p>
          {summary.paymentStatusUnavailable && (
            <p className="mt-1 text-xs text-amber-700">
              Statut de paiement momentanément indisponible : le montant payé peut être sous-estimé.
            </p>
          )}
        </Card>
      )}
      {loading ? (
        <LoadingState />
      ) : rides.length === 0 ? (
        <EmptyState message="Aucune course trouvée" />
      ) : (
        <Card className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b text-left text-gray-500">
                <th className="p-3">Trajet</th>
                <th className="p-3">Statut</th>
                <th className="p-3">Véhicule</th>
                <th className="p-3">Prix</th>
                <th className="p-3">Date</th>
                <th className="p-3"></th>
              </tr>
            </thead>
            <tbody>
              {rides.map((r) => (
                <tr key={r.id} className="border-b hover:bg-gray-50">
                  <td className="p-3">{r.pickupAddress ?? "—"} → {r.dropoffAddress ?? "—"}</td>
                  <td className="p-3"><StatusBadge status={r.status} /></td>
                  <td className="p-3">{r.vehicleType ?? "—"}</td>
                  <td className="p-3 text-[#6C63FF]">{formatCdf(r.priceCdf)}</td>
                  <td className="p-3 text-gray-500">{formatDate(r.createdAt)}</td>
                  <td className="p-3">
                    <button
                      type="button"
                      onClick={() => {
                        setSelected(r);
                        setNewStatus(r.isPaid ? "PAID" : (r.status ?? ""));
                        setAssignDriverId(r.driverId ?? "");
                      }}
                      className="text-[#6C63FF] hover:underline"
                    >
                      Détail
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <ListMoreFooter shown={rides.length} limit={limit} onMore={() => setLimit((l) => Math.min(LIST_MAX, l + LIST_STEP))} />
        </Card>
      )}

      <Modal open={!!selected} onClose={() => setSelected(null)} title="Détail course" wide>
        {selected && (
          <div className="space-y-3 text-sm">
            <p><span className="text-gray-500">ID:</span> {selected.id}</p>
            <div className="grid gap-3 md:grid-cols-2">
              <PersonCard
                title="Passager"
                person={rideDetail?.passenger ?? null}
                fallbackId={selected.passengerId}
                extra={rideDetail?.passengerCount && rideDetail.passengerCount > 1 ? `${rideDetail.passengerCount} passagers` : undefined}
              />
              <PersonCard
                title="Chauffeur"
                person={rideDetail?.driverPerson ?? null}
                fallbackId={selected.driverId ?? undefined}
                empty="Non assigné"
                extra={[
                  rideDetail?.driverPerson?.rating != null ? `★ ${Number(rideDetail.driverPerson.rating).toFixed(1)}` : null,
                  rideDetail?.driverPerson?.totalRides ? `${rideDetail.driverPerson.totalRides} courses` : null,
                  [rideDetail?.driverPerson?.vehicleModel, rideDetail?.driverPerson?.vehicleColor].filter(Boolean).join(" · ") || null,
                  rideDetail?.driverPerson?.plateNumber ? `Plaque ${rideDetail.driverPerson.plateNumber}` : null,
                ].filter(Boolean).join(" · ") || undefined}
              />
            </div>
            <p className="text-gray-600">
              {[
                rideDetail?.vehicleType ? `Gamme : ${rideDetail.vehicleType}` : null,
                rideDetail?.distanceKm != null ? `${Number(rideDetail.distanceKm).toFixed(1)} km` : null,
                rideDetail?.durationMin != null ? `${rideDetail.durationMin} min estimées` : null,
                rideDetail?.paymentMethod ? `Paiement : ${rideDetail.paymentMethod}` : null,
              ].filter(Boolean).join(" · ")}
            </p>
            <p className="text-gray-600">
              {[
                rideDetail?.createdAt ? `Demandée ${new Date(rideDetail.createdAt).toLocaleString("fr-CD")}` : null,
                rideDetail?.acceptedAt ? `acceptée ${new Date(rideDetail.acceptedAt).toLocaleTimeString("fr-CD")}` : null,
                rideDetail?.startedAt ? `démarrée ${new Date(rideDetail.startedAt).toLocaleTimeString("fr-CD")}` : null,
                rideDetail?.completedAt ? `terminée ${new Date(rideDetail.completedAt).toLocaleTimeString("fr-CD")}` : null,
                rideDetail?.cancelledAt ? `annulée ${new Date(rideDetail.cancelledAt).toLocaleTimeString("fr-CD")}${rideDetail.cancelReason ? ` (${rideDetail.cancelReason})` : ""}` : null,
              ].filter(Boolean).join(" · ")}
            </p>
            <p>
              <span className="text-gray-500">Statut:</span>{" "}
              <StatusBadge status={selected.status} />
              {paid && (
                <span className="ml-2">
                  <StatusBadge status="PAID" />
                </span>
              )}
            </p>
            <p><span className="text-gray-500">Départ:</span> {selected.pickupAddress}</p>
            <p><span className="text-gray-500">Arrivée:</span> {selected.dropoffAddress}</p>
            <p><span className="text-gray-500">Prix:</span> {formatCdf(selected.priceCdf)}</p>
            <GpsTraceMap
              title="Trace GPS du trajet"
              points={rideActive ? liveTrace : gpsTrace}
              livePosition={rideActive ? livePosition : null}
              pickup={
                detail?.pickupLat != null && detail?.pickupLng != null
                  ? { lat: detail.pickupLat, lng: detail.pickupLng }
                  : null
              }
              dropoff={
                detail?.dropoffLat != null && detail?.dropoffLng != null
                  ? { lat: detail.dropoffLat, lng: detail.dropoffLng }
                  : null
              }
              pickupLabel={selected.pickupAddress}
              dropoffLabel={selected.dropoffAddress}
              live={rideActive}
            />
            {rideActive && (
              <p className="text-xs text-gray-500">
                {socketLive
                  ? "Suivi WebSocket actif — position mise à jour en direct."
                  : "Connexion temps réel en cours… actualisation HTTP toutes les 15 s."}
              </p>
            )}
            {canAssignRide(selected) && (
              <AssignDriverPanel
                drivers={assignableDrivers}
                value={assignDriverId}
                onChange={setAssignDriverId}
                onAssign={saveAssignment}
                disabled={!isOpsAdmin}
                saving={saving}
                currentDriverId={selected.driverId ?? undefined}
                title="Assigner un livreur / chauffeur"
                fieldLabel="Livreur SENGA (KYC approuvé)"
                hint="L'assignation enregistre le chauffeur et passe la course en « Acceptée » si elle était en recherche."
              />
            )}
            {!readOnly && (
              <>
                <FieldLabel>Changer le statut</FieldLabel>
                <SelectInput
                  value={newStatus}
                  onChange={setNewStatus}
                  options={statusOptions}
                />
                {newStatus === "PAID" && (
                  <p className="text-xs text-gray-500">
                    « Payé » confirme le paiement côté caisse (Admin / Super admin uniquement). Si la course n&apos;est
                    pas encore terminée, elle sera d&apos;abord passée en Terminée.
                  </p>
                )}
                <BtnPrimary
                  onClick={saveStatus}
                  disabled={
                    saving ||
                    (newStatus === "PAID"
                      ? alreadyPaid
                      : !newStatus || newStatus === selected.status)
                  }
                >
                  {saving ? "Enregistrement…" : "Mettre à jour le statut"}
                </BtnPrimary>
              </>
            )}
            {canCancel(selected.status) && !readOnly && (
              <BtnDanger onClick={() => setCancelTarget(selected)}>Annuler la course</BtnDanger>
            )}
          </div>
        )}
      </Modal>

      <ConfirmDialog
        open={!!cancelTarget}
        onClose={() => setCancelTarget(null)}
        onConfirm={doCancel}
        title="Annuler la course"
        message="Cette action est irréversible. Confirmer l'annulation ?"
        confirmLabel="Annuler la course"
        danger
        loading={saving}
      />
    </div>
  );
}

function PersonCard({
  title,
  person,
  fallbackId,
  empty = "—",
  extra,
}: {
  title: string;
  person: { id: string; name: string | null; phone: string | null; publicId?: string | null; status?: string | null } | null;
  fallbackId?: string;
  empty?: string;
  extra?: string;
}) {
  if (!person && !fallbackId) {
    return (
      <div className="rounded border p-3">
        <p className="text-gray-500">{title}</p>
        <p>{empty}</p>
      </div>
    );
  }
  return (
    <div className="rounded border p-3 space-y-1">
      <p className="text-gray-500">{title}</p>
      <p className="font-medium">{person?.name ?? "Nom inconnu"}</p>
      {person?.phone ? (
        <p>
          <a className="text-indigo-600 underline" href={`tel:${person.phone}`}>{person.phone}</a>
          {" · "}
          <a className="text-green-700 underline" href={`https://wa.me/${person.phone.replace(/\D/g, "")}`} target="_blank" rel="noreferrer">WhatsApp</a>
        </p>
      ) : (
        <p className="text-gray-400">Téléphone inconnu</p>
      )}
      {extra && <p className="text-gray-600">{extra}</p>}
      <p className="text-xs text-gray-400">{person?.publicId ?? person?.id ?? fallbackId}{person?.status ? ` · ${person.status}` : ""}</p>
    </div>
  );
}
