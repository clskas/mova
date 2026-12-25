"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useAdmin } from "@/components/AdminProvider";
import { AuthenticatedMedia } from "@/components/AuthenticatedMedia";
import { AgentPushCard } from "@/components/AgentPushCard";
import { SoundAlertHost } from "@/components/SoundAlertHost";
import { ElectricityCityStats } from "@/components/ElectricityCityStats";
import { notifyPartnerAlert } from "@/lib/sound-alerts";
import {
  BtnDanger,
  BtnGhost,
  BtnPrimary,
  BtnSuccess,
  Card,
  EmptyState,
  ErrorBanner,
  FieldLabel,
  LoadingState,
  Modal,
  PageHeader,
  TextInput,
} from "@/components/ui";
import { fetchUsers, formatCdf, formatDate, MOVA_CITIES } from "@/lib/api";
import {
  cityIdOf,
  completeElectricityOrder,
  fetchElectricityChat,
  fetchElectricitySettings,
  fetchElectricityOrders,
  sendElectricityChat,
  fetchElectricitySummary,
  formatUsd,
  markElectricityImpossible,
  readElectricityReceipt,
  resendElectricityCodeSms,
  whatsappLink,
  releaseElectricityOrder,
  setElectricityReceiptPhoto,
  takeElectricityOrder,
  transferElectricityOrder,
  uploadElectricityReceipt,
  type ElectricityChat,
  type ElectricityFilter,
  type ElectricityOrder,
  type ElectricitySummary,
  type ResellerStatus,
} from "@/lib/electricity";

const TABS: { id: ElectricityFilter; label: string }[] = [
  { id: "open", label: "À traiter" },
  { id: "mine", label: "Mes commandes" },
  { id: "done", label: "Terminées aujourd’hui" },
  { id: "unpaid", label: "Non payées" },
  { id: "messages", label: "Messages clients" },
  { id: "history", label: "Historique" },
];

/** Jour de Kinshasa (AAAA-MM-JJ), décalé de `offsetDays`. */
function kinshasaDay(offsetDays = 0) {
  return new Date(Date.now() + 60 * 60 * 1000 + offsetDays * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

const IMPOSSIBLE_REASONS = [
  "Compteur inconnu chez Enka",
  "Nom du titulaire différent",
  "Guichet Enka fermé ou système en panne",
  "Montant refusé par Enka",
];

const STATUS_COLORS: Record<string, string> = {
  AWAITING_PAYMENT: "bg-gray-100 text-gray-600",
  PAID: "bg-amber-100 text-amber-800",
  IN_PROGRESS: "bg-sky-100 text-sky-800",
  COMPLETED: "bg-emerald-100 text-emerald-800",
  REFUND_PENDING: "bg-red-100 text-red-700",
  REFUNDED: "bg-violet-100 text-violet-800",
  CANCELLED: "bg-gray-100 text-gray-500",
};

const REFRESH_MS = 30_000;

export default function CourantEnkaPage() {
  const { canWrite, canAccess } = useAdmin();
  const readOnly = !canWrite("courant-enka");
  const [tab, setTab] = useState<ElectricityFilter>("open");
  const [histFrom, setHistFrom] = useState(() => kinshasaDay(-30));
  const [histTo, setHistTo] = useState(() => kinshasaDay());
  const [orders, setOrders] = useState<ElectricityOrder[]>([]);
  const [agentsMode, setAgentsMode] = useState<"MULTIPLE" | "SINGLE">("MULTIPLE");
  const [summary, setSummary] = useState<ElectricitySummary | null>(null);
  const [reseller, setReseller] = useState<ResellerStatus>({ enabled: false });
  const [agentCityName, setAgentCityName] = useState<string | null>(null);
  const [enkaRate, setEnkaRate] = useState<{ cdfPerUsd: number; updatedAt: string | null; stale: boolean } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [buyTarget, setBuyTarget] = useState<ElectricityOrder | null>(null);
  const [photoTarget, setPhotoTarget] = useState<ElectricityOrder | null>(null);
  const [failTarget, setFailTarget] = useState<ElectricityOrder | null>(null);
  const [chatTarget, setChatTarget] = useState<ElectricityOrder | null>(null);
  const [transferTarget, setTransferTarget] = useState<ElectricityOrder | null>(null);
  /** Super admin / admin : tableau « Par ville » à la place de la liste des commandes. */
  const [showCities, setShowCities] = useState(false);
  const isManager = canAccess("courant-enka-reglages");
  const [unreadChats, setUnreadChats] = useState(0);
  const [newCount, setNewCount] = useState(0);
  const knownIds = useRef<Set<string> | null>(null);

  const load = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        const [list, sum] = await Promise.all([
          fetchElectricityOrders(tab, tab === "history" ? histFrom : undefined, tab === "history" ? histTo : undefined),
          fetchElectricitySummary(),
        ]);
        setOrders(list.orders);
        setAgentsMode(list.agentsMode);
        setReseller(list.reseller ?? { enabled: false });
        setEnkaRate(list.enkaRate ?? null);
        setAgentCityName(list.agentCityName ?? null);
        setUnreadChats(list.unreadChats ?? 0);
        setSummary(sum);
        setError(null);
        if (tab === "open") {
          const ids = new Set(list.orders.filter((o) => o.status === "PAID").map((o) => o.id));
          if (knownIds.current) {
            const fresh = Array.from(ids).filter((id) => !knownIds.current!.has(id)).length;
            if (fresh > 0) setNewCount((n) => n + fresh);
          }
          knownIds.current = ids;
        }
      } catch (e) {
        setError(e instanceof Error ? e.message : "Chargement impossible");
      } finally {
        setLoading(false);
      }
    },
    [tab, histFrom, histTo],
  );

  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(true), REFRESH_MS);
    return () => clearInterval(timer);
  }, [load]);

  // Alerte sonore : nouvelle commande payée ou nouveau message d'un client, quel que soit l'onglet ouvert.
  const alertPaid = useRef<Set<string> | null>(null);
  const alertUnread = useRef<number | null>(null);
  const alertMine = useRef<Set<string> | null>(null);
  /** Commandes déjà vues dans la file : les prendre soi-même ne sonne pas. */
  const seenPaid = useRef<Set<string>>(new Set());
  useEffect(() => {
    let stopped = false;
    const watch = async () => {
      try {
        const list = await fetchElectricityOrders("open");
        if (stopped) return;
        const paid = list.orders.filter((o) => o.status === "PAID");
        if (alertPaid.current) {
          for (const o of paid) {
            if (alertPaid.current.has(o.id)) continue;
            notifyPartnerAlert({
              key: `courant-paid:${o.id}`,
              title: "Nouvelle commande de courant",
              body: `${amountLabel(o)} — compteur ${o.meterNumber}${o.cityName ? ` (${o.cityName})` : ""}`,
              tag: "senga-courant-order",
            });
          }
        }
        alertPaid.current = new Set(paid.map((o) => o.id));
        // Commande transférée par un responsable : elle arrive directement dans « Mes commandes ».
        const mine = await fetchElectricityOrders("mine");
        if (stopped) return;
        const mineIds = mine.orders.filter((o) => o.status === "IN_PROGRESS").map((o) => o.id);
        if (alertMine.current) {
          for (const o of mine.orders) {
            if (o.status !== "IN_PROGRESS" || alertMine.current.has(o.id) || seenPaid.current.has(o.id)) continue;
            notifyPartnerAlert({
              key: `courant-transfer:${o.id}`,
              title: "Commande de courant transférée",
              body: `${amountLabel(o)} — compteur ${o.meterNumber}${o.cityName ? ` (${o.cityName})` : ""} : elle est dans « Mes commandes ».`,
              tag: "senga-courant-transfer",
            });
          }
        }
        alertMine.current = new Set(mineIds);
        paid.forEach((o) => seenPaid.current.add(o.id));
        const unread = list.unreadChats ?? 0;
        if (alertUnread.current !== null && unread > alertUnread.current) {
          notifyPartnerAlert({
            key: `courant-chat:${Date.now()}`,
            title: "Nouveau message d’un client",
            body: "Ouvrez l’onglet « Messages clients » pour répondre.",
            tag: "senga-courant-chat",
          });
        }
        alertUnread.current = unread;
      } catch {
        /* réessai au prochain tour */
      }
    };
    void watch();
    const timer = setInterval(() => void watch(), REFRESH_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    const waiting = orders.filter((o) => o.status === "PAID").length;
    document.title = waiting > 0 && tab === "open" ? `(${waiting}) Sombela nga Courant` : "Sombela nga Courant";
  }, [orders, tab]);

  const run = async (id: string, action: () => Promise<unknown>) => {
    setBusyId(id);
    try {
      await action();
      await load(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Action impossible");
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="space-y-4">
      <PageHeader
        title="Sombela nga Courant"
        subtitle="Courant prépayé Enka : achetez au guichet les commandes payées, puis envoyez le code au client."
        action={
          canAccess("courant-enka-reglages") ? (
            <Link href="/courant-enka/reglages" className="text-sm text-[#6C63FF] hover:underline">
              Réglages
            </Link>
          ) : null
        }
      />

      {!readOnly ? <SoundAlertHost what="nouvelles commandes de courant et les messages des clients" /> : null}
      {!readOnly ? <AgentPushCard /> : null}

      {agentCityName ? (
        <p className="rounded-xl bg-indigo-50 px-4 py-2 text-sm text-indigo-900">
          Vous recevez les commandes de <strong>{agentCityName}</strong>.
        </p>
      ) : null}
      {summary ? <SummaryCard summary={summary} /> : null}
      {enkaRate ? <EnkaRateBanner rate={enkaRate} canEdit={canAccess("courant-enka-reglages")} /> : null}
      {reseller.enabled ? <ResellerBanner reseller={reseller} canSeeBalance={canAccess("courant-enka-solde")} /> : null}

      {newCount > 0 ? (
        <button
          type="button"
          onClick={() => setNewCount(0)}
          className="w-full rounded-xl bg-amber-100 px-4 py-3 text-left text-sm font-medium text-amber-900"
        >
          {newCount} nouvelle{newCount > 1 ? "s" : ""} commande{newCount > 1 ? "s" : ""} payée{newCount > 1 ? "s" : ""} — touchez pour masquer
        </button>
      ) : null}

      <div className="flex gap-2 overflow-x-auto pb-1">
        {TABS.map((t) => (
          <button
            key={t.id}
            type="button"
            onClick={() => {
              setTab(t.id);
              setShowCities(false);
            }}
            className={`whitespace-nowrap rounded-full px-4 py-2 text-sm ${
              tab === t.id && !showCities ? "bg-[#6C63FF] text-white" : "bg-white text-gray-600 border border-gray-200"
            }`}
          >
            {t.label}
            {t.id === "messages" && unreadChats > 0 ? (
              <span className="ml-2 rounded-full bg-red-500 px-2 py-0.5 text-xs text-white">{unreadChats}</span>
            ) : null}
          </button>
        ))}
        {isManager ? (
          <button
            type="button"
            onClick={() => setShowCities(true)}
            className={`whitespace-nowrap rounded-full px-4 py-2 text-sm ${
              showCities ? "bg-[#6C63FF] text-white" : "bg-white text-gray-600 border border-gray-200"
            }`}
          >
            📊 Par ville
          </button>
        ) : null}
      </div>

      {showCities ? <ElectricityCityStats /> : null}

      {!showCities && tab === "history" ? (
        <div className="flex flex-wrap items-end gap-3 rounded-xl bg-white border border-gray-200 px-4 py-3 text-sm">
          <label className="flex flex-col gap-1">
            <span className="text-xs text-gray-500">Du</span>
            <input
              type="date"
              value={histFrom}
              max={histTo}
              onChange={(e) => setHistFrom(e.target.value || kinshasaDay(-30))}
              className="rounded-lg border px-3 py-2"
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-xs text-gray-500">Au</span>
            <input
              type="date"
              value={histTo}
              min={histFrom}
              max={kinshasaDay()}
              onChange={(e) => setHistTo(e.target.value || kinshasaDay())}
              className="rounded-lg border px-3 py-2"
            />
          </label>
          {!loading ? (
            <p className="text-gray-600">
              {orders.length} commande{orders.length > 1 ? "s" : ""} terminée{orders.length > 1 ? "s" : ""} ou remboursée
              {orders.length > 1 ? "s" : ""}
              {orders.length >= 200 ? " (les 200 plus récentes : réduisez la période)" : ""}
            </p>
          ) : null}
        </div>
      ) : null}

      {error ? <ErrorBanner message={error} onRetry={() => void load()} /> : null}
      {showCities ? null : loading ? (
        <LoadingState message="Chargement des commandes…" />
      ) : orders.length === 0 ? (
        <EmptyState
          message={
            tab === "open"
              ? "Aucune commande à traiter pour le moment."
              : tab === "history"
                ? "Aucune commande terminée ou remboursée sur cette période."
                : "Aucune commande."
          }
        />
      ) : (
        <div className="grid gap-3 md:grid-cols-2">
          {orders.map((o) => (
            <OrderCard
              key={o.id}
              order={o}
              agentsMode={agentsMode}
              readOnly={readOnly}
              isManager={isManager}
              busy={busyId === o.id}
              onTake={() => run(o.id, () => takeElectricityOrder(o.id))}
              onRelease={() => run(o.id, () => releaseElectricityOrder(o.id))}
              onTransfer={() => setTransferTarget(o)}
              onBuy={() => setBuyTarget(o)}
              onImpossible={() => setFailTarget(o)}
              onPhoto={() => setPhotoTarget(o)}
              onResendSms={() => run(o.id, () => resendElectricityCodeSms(o.id))}
              onChat={() => setChatTarget(o)}
            />
          ))}
        </div>
      )}

      <BuyModal
        order={buyTarget}
        reseller={reseller}
        onClose={() => setBuyTarget(null)}
        onDone={async () => {
          setBuyTarget(null);
          await load(true);
        }}
      />
      <ChatModal
        order={chatTarget}
        readOnly={readOnly}
        onClose={() => {
          setChatTarget(null);
          void load(true);
        }}
      />
      <PhotoModal
        order={photoTarget}
        onClose={() => setPhotoTarget(null)}
        onDone={async () => {
          setPhotoTarget(null);
          await load(true);
        }}
      />
      {transferTarget ? (
        <TransferModal
          order={transferTarget}
          onClose={() => setTransferTarget(null)}
          onDone={async () => {
            setTransferTarget(null);
            await load(true);
          }}
        />
      ) : null}
      <ImpossibleModal
        order={failTarget}
        onClose={() => setFailTarget(null)}
        onDone={async () => {
          setFailTarget(null);
          await load(true);
        }}
      />
    </div>
  );
}

/** Montant de courant d'une commande : en $ (Enka vend en dollars), ou en FC pour les anciennes commandes. */
function amountLabel(o: { amountUsd: number | null; amountCdf: number }) {
  return o.amountUsd != null ? formatUsd(o.amountUsd) : formatCdf(o.amountCdf);
}

function EnkaRateBanner({
  rate,
  canEdit,
}: {
  rate: { cdfPerUsd: number; updatedAt: string | null; stale: boolean };
  canEdit: boolean;
}) {
  return (
    <div
      className={`rounded-xl px-4 py-3 text-sm ${rate.stale ? "bg-amber-100 text-amber-900" : "bg-gray-50 text-gray-700"}`}
    >
      {rate.cdfPerUsd > 0 ? (
        <>
          <span className="font-semibold">Taux Enka : 1 $ = {formatCdf(rate.cdfPerUsd)}</span>
          {rate.updatedAt ? ` (mis à jour le ${new Date(rate.updatedAt).toLocaleDateString("fr-FR")})` : ""}.
          {rate.stale ? " Plus de 7 jours : vérifiez-le au guichet Enka." : ""}
        </>
      ) : (
        <span className="font-semibold">Taux Enka non réglé : les clients ne peuvent pas commander.</span>
      )}
      {canEdit && (rate.stale || !rate.cdfPerUsd) ? (
        <Link href="/courant-enka/reglages" className="ml-2 underline">
          Mettre à jour
        </Link>
      ) : null}
    </div>
  );
}

function SummaryCard({ summary }: { summary: ElectricitySummary }) {
  return (
    <Card className="p-4">
      <div className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
        <Stat label="À traiter" value={String(summary.openCount)} />
        <Stat
          label="Achetées au guichet aujourd’hui"
          value={`${summary.completedCount - (summary.resellerCount ?? 0)} · ${
            summary.boughtUsd ? `${formatUsd(summary.boughtUsd)} (${formatCdf(summary.boughtCdf)})` : formatCdf(summary.boughtCdf)
          }`}
        />
        <Stat label="Remboursées aujourd’hui" value={String(summary.refundedCount)} />
        {summary.resellerCount > 0 ? (
          <Stat
            label="Payées sur le solde SENGA chez Enka"
            value={`${summary.resellerCount} · ${formatCdf(summary.resellerSoldCdf)}`}
          />
        ) : null}
        {summary.cashFloatMode === "ADVANCE" ? (
          <Stat
            label={`Reste de l’avance (${formatCdf(summary.dailyAdvanceCdf)})`}
            value={formatCdf(summary.advanceLeftCdf ?? 0)}
            warn={(summary.advanceLeftCdf ?? 0) < 0}
          />
        ) : (
          <Stat label="À rembourser à l’agent" value={formatCdf(summary.owedToAgentCdf ?? 0)} />
        )}
      </div>
    </Card>
  );
}

function ResellerBanner({
  reseller,
  canSeeBalance,
}: {
  reseller: Extract<ResellerStatus, { enabled: true }>;
  canSeeBalance: boolean;
}) {
  const auto = reseller.mode === "API" && reseller.autoConnected;
  return (
    <div
      className={`rounded-xl px-4 py-3 text-sm ${reseller.low ? "bg-amber-100 text-amber-900" : "bg-indigo-50 text-indigo-900"}`}
    >
      <span className="font-semibold">Solde SENGA chez Enka : {formatCdf(reseller.balanceCdf)}</span>
      {" — "}
      {auto
        ? "les commandes payées reçoivent leur code automatiquement ; celles qui restent ici sont à traiter à la main."
        : "générez le code sur le portail revendeur tant que le solde suffit, sinon passez au guichet."}
      {reseller.low ? " Solde bas : prévenez le responsable pour racheter du crédit." : ""}
      {canSeeBalance ? (
        <Link href="/courant-enka/solde" className="ml-2 underline">
          Voir le solde
        </Link>
      ) : null}
    </div>
  );
}

function Stat({ label, value, warn }: { label: string; value: string; warn?: boolean }) {
  return (
    <div>
      <div className="text-xs text-gray-500">{label}</div>
      <div className={`font-semibold ${warn ? "text-red-600" : "text-[#1A1A2E]"}`}>{value}</div>
    </div>
  );
}

function CopyButton({ value }: { value: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="ml-2 text-xs text-[#6C63FF]"
      onClick={() => {
        void navigator.clipboard?.writeText(value).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        });
      }}
    >
      {copied ? "Copié" : "Copier"}
    </button>
  );
}

function OrderCard({
  order: o,
  agentsMode,
  readOnly,
  isManager,
  busy,
  onTake,
  onRelease,
  onTransfer,
  onBuy,
  onImpossible,
  onPhoto,
  onResendSms,
  onChat,
}: {
  order: ElectricityOrder;
  agentsMode: "MULTIPLE" | "SINGLE";
  readOnly: boolean;
  /** Réglages : peut traiter / rendre une commande prise par un agent absent. */
  isManager: boolean;
  busy: boolean;
  onTake: () => void;
  onRelease: () => void;
  /** Réglages : donner la commande à un agent précis (toutes villes). */
  onTransfer: () => void;
  onBuy: () => void;
  onImpossible: () => void;
  onPhoto: () => void;
  onResendSms: () => void;
  onChat: () => void;
}) {
  const takenByOther = agentsMode === "MULTIPLE" && o.status === "IN_PROGRESS" && !o.takenByMe && !isManager;
  const canTake = agentsMode === "MULTIPLE" && o.status === "PAID";
  const canAct =
    !readOnly &&
    (o.status === "PAID" || o.status === "IN_PROGRESS") &&
    !takenByOther &&
    (agentsMode === "SINGLE" || o.status === "IN_PROGRESS" || !canTake);
  return (
    <Card className="p-4 space-y-3">
      <div className="flex items-start justify-between gap-2">
        <div>
          <div className="text-xs text-gray-500">Courant à acheter</div>
          <div className="text-2xl font-bold text-[#1A1A2E]">{amountLabel(o)}</div>
          <div className="text-xs text-gray-500">
            {o.payCurrency === "USD" && o.totalUsd != null && o.feeUsd != null
              ? `Payé en dollars (Mobile Money) : ${formatUsd(o.totalUsd)} (dont frais ${formatUsd(o.feeUsd)})`
              : `Payé par le client : ${formatCdf(o.totalCdf)} (dont frais ${formatCdf(o.feeCdf)})`}
            {o.rateCdfPerUsd ? ` · taux ${formatCdf(o.rateCdfPerUsd)} pour 1 $` : ""}
          </div>
        </div>
        <span className={`rounded-full px-3 py-1 text-xs font-medium ${STATUS_COLORS[o.status] ?? ""}`}>{o.statusLabel}</span>
      </div>
      {o.chatOpen || (o.unreadMessages ?? 0) > 0 ? (
        <button
          type="button"
          onClick={onChat}
          className={`w-full rounded-lg px-3 py-2 text-left text-sm ${
            (o.unreadMessages ?? 0) > 0 ? "bg-red-50 font-medium text-red-700" : "bg-indigo-50 text-indigo-700"
          }`}
        >
          {(o.unreadMessages ?? 0) > 0
            ? `💬 ${o.unreadMessages} message${(o.unreadMessages ?? 0) > 1 ? "s" : ""} du client — répondre`
            : "💬 Discuter avec le client"}
        </button>
      ) : null}

      <div className="rounded-xl bg-gray-50 p-3 text-sm space-y-1">
        <div>
          Compteur : <span className="font-mono font-semibold">{o.meterNumber}</span>
          <CopyButton value={o.meterNumber} />
        </div>
        <div>Titulaire : <span className="font-medium">{o.holderName}</span></div>
        {o.cityName ? <div>Ville : <span className="font-medium">{o.cityName}</span></div> : null}
        <div>
          Téléphone :{" "}
          <a className="text-[#6C63FF]" href={`tel:${o.phone}`}>
            {o.phone}
          </a>
        </div>
        <div className="text-xs text-gray-500">
          {o.paidAt ? `Payée le ${formatDate(o.paidAt)}` : `Créée le ${formatDate(o.createdAt)}`}
          {o.outsideHours ? " · commandée hors heures du guichet" : ""}
        </div>
        {o.agentName ? <div className="text-xs text-gray-500">Agent : {o.agentName}{o.takenByMe ? " (vous)" : ""}</div> : null}
      </div>

      {o.status === "COMPLETED" ? (
        <div className="space-y-2 text-sm">
          <div>
            Code envoyé : <span className="font-mono font-semibold">{o.rechargeCode}</span>
            {o.vendSource && o.vendSource !== "COUNTER" ? (
              <span className="ml-2 rounded-full bg-indigo-50 px-2 py-0.5 text-xs text-indigo-700">
                {o.vendSource === "API" ? "Recharge automatique" : "Portail revendeur SENGA"}
              </span>
            ) : null}
          </div>
          <div
            className={`rounded-lg px-3 py-2 text-xs ${
              o.codeViewedAt ? "bg-emerald-50 text-emerald-800" : "bg-gray-50 text-gray-600"
            }`}
          >
            {o.codeViewedAt
              ? `✓ Code vu par le client dans l’app le ${formatDate(o.codeViewedAt)}.`
              : "Le client n’a pas encore ouvert le code dans l’app (il peut l’avoir reçu par SMS)."}
          </div>
          {o.codeSmsSent === false ? (
            <div className="rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-900 space-y-2">
              <div>
                Le SMS n’est pas parti (crédit SMS épuisé ?). Le client a quand même le code dans l’app ; s’il ne l’a pas,
                envoyez-le par WhatsApp ou renvoyez le SMS.
              </div>
              {!readOnly ? (
                <div className="flex flex-wrap gap-2">
                  {o.codeMessage ? (
                    <a
                      href={whatsappLink(o.phone, o.codeMessage)}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="rounded-lg bg-emerald-600 px-3 py-1.5 text-white"
                    >
                      Envoyer par WhatsApp
                    </a>
                  ) : null}
                  <BtnGhost onClick={onResendSms} disabled={busy}>
                    Renvoyer le SMS
                  </BtnGhost>
                </div>
              ) : null}
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-2 text-xs text-gray-600">
              <span>
                {o.codeSmsSent === true
                  ? o.codeSmsAt
                    ? `SMS accepté par l’opérateur le ${formatDate(o.codeSmsAt)}${
                        (o.codeSmsCount ?? 0) > 1 ? ` (${o.codeSmsCount} envois)` : ""
                      }.`
                    : "SMS du code envoyé au client."
                  : "SMS du code : pas d’information (commande d’avant l’envoi automatique)."}
              </span>
              {!readOnly ? (
                <BtnGhost onClick={onResendSms} disabled={busy}>
                  Renvoyer le SMS
                </BtnGhost>
              ) : null}
            </div>
          )}
          {o.receiptPhotoUrl ? (
            <AuthenticatedMedia url={o.receiptPhotoUrl} alt="Reçu Enka" className="max-h-48 rounded-lg border" zoomable />
          ) : null}
          {!readOnly ? (
            <BtnGhost onClick={onPhoto}>{o.receiptPhotoUrl ? "Remplacer la photo du reçu" : "Ajouter la photo du reçu"}</BtnGhost>
          ) : null}
        </div>
      ) : null}
      {o.failureReason && (o.status === "REFUNDED" || o.status === "REFUND_PENDING") ? (
        <div className="text-sm text-red-700">Motif : {o.failureReason}</div>
      ) : null}

      {!readOnly ? (
        <div className="flex flex-wrap gap-2">
          {canTake ? (
            <BtnPrimary onClick={onTake} disabled={busy}>
              Je prends la commande
            </BtnPrimary>
          ) : null}
          {canAct ? (
            <>
              <BtnSuccess onClick={onBuy} disabled={busy}>
                Acheté — envoyer le code
              </BtnSuccess>
              <BtnDanger onClick={onImpossible} disabled={busy}>
                Impossible
              </BtnDanger>
            </>
          ) : null}
          {o.status === "IN_PROGRESS" && (o.takenByMe || isManager) && agentsMode === "MULTIPLE" ? (
            <BtnGhost onClick={onRelease} disabled={busy}>
              Rendre
            </BtnGhost>
          ) : null}
          {isManager && !readOnly && (o.status === "PAID" || o.status === "IN_PROGRESS") ? (
            <BtnGhost onClick={onTransfer} disabled={busy}>
              Transférer à…
            </BtnGhost>
          ) : null}
          {o.status === "REFUND_PENDING" ? (
            <BtnDanger onClick={onImpossible} disabled={busy}>
              Relancer le remboursement
            </BtnDanger>
          ) : null}
        </div>
      ) : null}
    </Card>
  );
}

function PhotoPicker({ onPicked, label }: { onPicked: (file: File | null) => void; label: string }) {
  return (
    <label className="block">
      <FieldLabel>{label}</FieldLabel>
      <input
        type="file"
        accept="image/*"
        capture="environment"
        className="block w-full text-sm"
        onChange={(e) => onPicked(e.target.files?.[0] ?? null)}
      />
    </label>
  );
}

function BuyModal({
  order,
  reseller,
  onClose,
  onDone,
}: {
  order: ElectricityOrder | null;
  reseller: ResellerStatus;
  onClose: () => void;
  onDone: () => Promise<void>;
}) {
  const [code, setCode] = useState("");
  const [source, setSource] = useState<"COUNTER" | "RESELLER">("COUNTER");
  const [file, setFile] = useState<File | null>(null);
  const [photoUrl, setPhotoUrl] = useState<string | null>(null);
  const [reading, setReading] = useState(false);
  const [readInfo, setReadInfo] = useState<{ found: boolean; warnings: string[] } | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setCode("");
    setFile(null);
    setPhotoUrl(null);
    setReadInfo(null);
    setError(null);
    // Portail revendeur proposé par défaut quand le solde SENGA suffit ; sinon le guichet.
    setSource(reseller.enabled && order && reseller.balanceCdf >= order.amountCdf ? "RESELLER" : "COUNTER");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [order?.id]);
  if (!order) return null;
  /** Photo choisie : envoyée tout de suite, puis le code est lu automatiquement. */
  const onPhoto = async (picked: File | null) => {
    setFile(picked);
    setPhotoUrl(null);
    setReadInfo(null);
    if (!picked) return;
    setReading(true);
    try {
      const url = await uploadElectricityReceipt(picked);
      setPhotoUrl(url);
      const res = await readElectricityReceipt(order.id, url);
      if (res.rechargeCode) setCode((current) => (current.trim() ? current : res.rechargeCode!));
      setReadInfo({ found: !!res.rechargeCode, warnings: res.warnings ?? [] });
    } catch (e) {
      setReadInfo({ found: false, warnings: [e instanceof Error ? e.message : "Lecture impossible : saisissez le code."] });
    } finally {
      setReading(false);
    }
  };
  const submit = async () => {
    setSaving(true);
    setError(null);
    try {
      const receiptUrl = photoUrl ?? (file ? await uploadElectricityReceipt(file) : null);
      await completeElectricityOrder(order.id, code.trim(), receiptUrl, source);
      await onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Envoi impossible");
    } finally {
      setSaving(false);
    }
  };
  return (
    <Modal
      open
      onClose={onClose}
      title="Courant acheté"
      footer={
        <div className="flex justify-end gap-2">
          <BtnGhost onClick={onClose} disabled={saving}>Annuler</BtnGhost>
          <BtnSuccess onClick={() => void submit()} disabled={saving || reading || code.trim().length < 4}>
            {saving ? "Envoi…" : "Envoyer le code au client"}
          </BtnSuccess>
        </div>
      }
    >
      <div className="space-y-4 text-sm">
        <p>
          Compteur <span className="font-mono font-semibold">{order.meterNumber}</span> —{" "}
          <span className="font-semibold">{order.amountUsd != null ? `acheter ${amountLabel(order)}` : amountLabel(order)}</span> —{" "}
          {order.holderName}
        </p>
        {reseller.enabled ? (
          <div className="space-y-2">
            <FieldLabel>Où avez-vous obtenu le code ?</FieldLabel>
            <label className="flex items-start gap-2">
              <input type="radio" checked={source === "RESELLER"} onChange={() => setSource("RESELLER")} />
              <span>
                Portail revendeur SENGA (payé sur le solde SENGA chez Enka : {formatCdf(reseller.balanceCdf)})
                {reseller.balanceCdf < order.amountCdf ? (
                  <span className="block text-xs text-amber-700">Solde insuffisant pour ce montant : passez plutôt au guichet.</span>
                ) : null}
              </span>
            </label>
            <label className="flex items-start gap-2">
              <input type="radio" checked={source === "COUNTER"} onChange={() => setSource("COUNTER")} />
              <span>Guichet Enka (payé avec l’argent de la caisse)</span>
            </label>
          </div>
        ) : null}
        <PhotoPicker label="Photo du reçu : le code est lu automatiquement" onPicked={(f) => void onPhoto(f)} />
        {reading ? <p className="text-xs text-gray-500">Lecture du code sur la photo…</p> : null}
        {readInfo ? (
          <div className={`rounded-lg px-3 py-2 text-xs ${readInfo.warnings.length ? "bg-amber-50 text-amber-900" : "bg-emerald-50 text-emerald-800"}`}>
            {readInfo.found ? "Code lu sur la photo : comparez-le avec le reçu avant d’envoyer." : null}
            {readInfo.warnings.map((w) => (
              <div key={w}>{w}</div>
            ))}
          </div>
        ) : null}
        <label className="block">
          <FieldLabel>Code de recharge (tel qu’il est écrit sur le reçu Enka)</FieldLabel>
          <TextInput value={code} onChange={setCode} inputMode="numeric" placeholder="Ex. 1234 5678 9012 3456 7890" maxLength={80} />
        </label>
        <p className="text-xs text-gray-500">Le client reçoit le code par notification et par SMS, et la photo dans l’app.</p>
        {error ? <ErrorBanner message={error} /> : null}
      </div>
    </Modal>
  );
}

/** Chat avec le client (texte et photos), rafraîchi toutes les 10 s. */
function ChatModal({ order, readOnly, onClose }: { order: ElectricityOrder | null; readOnly: boolean; onClose: () => void }) {
  const [chat, setChat] = useState<ElectricityChat | null>(null);
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const orderId = order?.id;
  useEffect(() => {
    setChat(null);
    setText("");
    setError(null);
    if (!orderId) return;
    let alive = true;
    const refresh = () =>
      fetchElectricityChat(orderId)
        .then((c) => alive && setChat(c))
        .catch((e) => alive && setError(e instanceof Error ? e.message : "Chargement impossible"));
    void refresh();
    const timer = setInterval(() => void refresh(), 10_000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [orderId]);
  if (!order) return null;
  const send = async (photo?: File | null) => {
    setSending(true);
    setError(null);
    try {
      const photoUrl = photo ? await uploadElectricityReceipt(photo) : null;
      setChat(await sendElectricityChat(order.id, text.trim(), photoUrl));
      setText("");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Envoi impossible");
    } finally {
      setSending(false);
    }
  };
  return (
    <Modal open onClose={onClose} title={`Chat — compteur ${order.meterNumber}`}>
      <div className="space-y-3">
        <div className="text-xs text-gray-500">
          Client : {order.holderName} · {order.phone}. Le client voit « Agent SENGA », pas votre nom. Il reçoit une
          notification à chaque message.
        </div>
        <div className="max-h-80 space-y-2 overflow-y-auto rounded-xl bg-gray-50 p-3">
          {!chat ? (
            <div className="text-sm text-gray-500">Chargement…</div>
          ) : chat.messages.length === 0 ? (
            <div className="text-sm text-gray-500">Aucun message pour l’instant.</div>
          ) : (
            chat.messages.map((m) => (
              <div key={m.id} className={`flex ${m.fromAgent ? "justify-end" : "justify-start"}`}>
                <div
                  className={`max-w-[80%] rounded-2xl px-3 py-2 text-sm ${
                    m.fromAgent ? "bg-[#6C63FF] text-white" : "bg-white border border-gray-200"
                  }`}
                >
                  <div className="text-[10px] opacity-70">
                    {m.fromAgent ? m.senderName ?? "Agent" : "Client"} · {formatDate(m.createdAt)}
                  </div>
                  {m.photoUrl ? (
                    <AuthenticatedMedia url={m.photoUrl} alt="Photo" className="my-1 max-h-48 rounded-lg" zoomable />
                  ) : null}
                  {m.text ? <div className="whitespace-pre-wrap">{m.text}</div> : null}
                </div>
              </div>
            ))
          )}
        </div>
        {error ? <div className="text-sm text-red-600">{error}</div> : null}
        {chat && !chat.open ? (
          <div className="text-xs text-gray-500">Chat fermé (plus de 48 h après la fin de la commande).</div>
        ) : !readOnly ? (
          <div className="space-y-2">
            <textarea
              value={text}
              onChange={(e) => setText(e.target.value)}
              rows={2}
              maxLength={1000}
              placeholder="Votre réponse au client…"
              className="w-full rounded-lg border border-gray-200 p-2 text-sm"
            />
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="cursor-pointer text-sm text-[#6C63FF]">
                📷 Envoyer une photo
                <input
                  type="file"
                  accept="image/*"
                  className="hidden"
                  disabled={sending}
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    e.target.value = "";
                    if (f) void send(f);
                  }}
                />
              </label>
              <BtnPrimary onClick={() => void send()} disabled={sending || !text.trim()}>
                {sending ? "Envoi…" : "Envoyer"}
              </BtnPrimary>
            </div>
          </div>
        ) : null}
      </div>
    </Modal>
  );
}

function PhotoModal({ order, onClose, onDone }: { order: ElectricityOrder | null; onClose: () => void; onDone: () => Promise<void> }) {
  const [file, setFile] = useState<File | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setFile(null);
    setError(null);
  }, [order?.id]);
  if (!order) return null;
  const submit = async () => {
    if (!file) return;
    setSaving(true);
    try {
      await setElectricityReceiptPhoto(order.id, await uploadElectricityReceipt(file));
      await onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Envoi impossible");
    } finally {
      setSaving(false);
    }
  };
  return (
    <Modal
      open
      onClose={onClose}
      title="Photo du reçu"
      footer={
        <div className="flex justify-end gap-2">
          <BtnGhost onClick={onClose} disabled={saving}>Annuler</BtnGhost>
          <BtnPrimary onClick={() => void submit()} disabled={saving || !file}>
            {saving ? "Envoi…" : "Envoyer au client"}
          </BtnPrimary>
        </div>
      }
    >
      <PhotoPicker label="Photo du reçu Enka" onPicked={setFile} />
      {error ? <div className="mt-3"><ErrorBanner message={error} /></div> : null}
    </Modal>
  );
}

function ImpossibleModal({ order, onClose, onDone }: { order: ElectricityOrder | null; onClose: () => void; onDone: () => Promise<void> }) {
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setReason(order?.failureReason ?? "");
    setError(null);
  }, [order?.id, order?.failureReason]);
  if (!order) return null;
  const submit = async () => {
    setSaving(true);
    setError(null);
    try {
      await markElectricityImpossible(order.id, reason.trim());
      await onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Remboursement impossible pour le moment");
    } finally {
      setSaving(false);
    }
  };
  return (
    <Modal
      open
      onClose={onClose}
      title="Achat impossible"
      footer={
        <div className="flex justify-end gap-2">
          <BtnGhost onClick={onClose} disabled={saving}>Annuler</BtnGhost>
          <BtnDanger onClick={() => void submit()} disabled={saving || reason.trim().length < 3}>
            {saving ? "Remboursement…" : `Rembourser ${formatCdf(order.totalCdf)}`}
          </BtnDanger>
        </div>
      }
    >
      <div className="space-y-3 text-sm">
        <p>
          Le client sera remboursé automatiquement de <strong>{formatCdf(order.totalCdf)}</strong> sur son portefeuille SENGA
          {order.payCurrency === "USD" && order.totalUsd != null
            ? ` (il a payé ${formatUsd(order.totalUsd)} ; converti au taux de sa commande)`
            : ""}{" "}
          et recevra un SMS avec le motif.
        </p>
        <div className="flex flex-wrap gap-2">
          {IMPOSSIBLE_REASONS.map((r) => (
            <button
              key={r}
              type="button"
              onClick={() => setReason(r)}
              className={`rounded-full border px-3 py-1 text-xs ${reason === r ? "border-[#6C63FF] text-[#6C63FF]" : "border-gray-200"}`}
            >
              {r}
            </button>
          ))}
        </div>
        <label className="block">
          <FieldLabel>Motif</FieldLabel>
          <TextInput value={reason} onChange={setReason} maxLength={200} placeholder="Pourquoi l’achat est impossible" />
        </label>
        {error ? <ErrorBanner message={error} /> : null}
      </div>
    </Modal>
  );
}

const CITY_NAME: Record<string, string> = Object.fromEntries(MOVA_CITIES.map((n) => [cityIdOf(n), n]));
/** Niveau d'accès des agents Enka (admin › Utilisateurs). */
const ENKA_AGENT_LEVEL = "courant-enka";

/** Super admin / admin : donner la commande à un agent Enka précis, de n'importe quelle ville. */
function TransferModal({ order, onClose, onDone }: { order: ElectricityOrder; onClose: () => void; onDone: () => Promise<void> }) {
  const [agents, setAgents] = useState<{ id: string; name: string; cityName: string | null }[] | null>(null);
  const [choice, setChoice] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    Promise.all([
      fetchUsers(0, 200, undefined, false, undefined, { role: "SUPPORT" }),
      fetchElectricitySettings().catch(() => null),
    ])
      .then(([users, settings]) => {
        const cityOf = settings?.settings.agentCities ?? {};
        setAgents(
          users.data
            .filter((u) => (u.accessLevelIds ?? []).includes(ENKA_AGENT_LEVEL))
            .map((u) => ({
              id: u.id,
              name: [u.firstName, u.lastName].filter(Boolean).join(" ").trim() || u.phone || u.email || u.id,
              cityName: cityOf[u.id] ? CITY_NAME[cityOf[u.id]] ?? cityOf[u.id] : null,
            }))
            .sort((a, b) => (a.cityName ?? "~").localeCompare(b.cityName ?? "~") || a.name.localeCompare(b.name)),
        );
      })
      .catch((e) => setError(e instanceof Error ? e.message : "Liste des agents indisponible"));
  }, []);

  const target = agents?.find((a) => a.id === choice);
  const submit = async () => {
    if (!target) return;
    setSaving(true);
    setError(null);
    try {
      await transferElectricityOrder(order.id, target.id, target.name);
      await onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Transfert impossible");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open
      onClose={onClose}
      title="Transférer la commande"
      footer={
        <div className="flex justify-end gap-2">
          <BtnGhost onClick={onClose} disabled={saving}>Annuler</BtnGhost>
          <BtnPrimary onClick={() => void submit()} disabled={saving || !target}>
            {saving ? "Transfert…" : target ? `Donner à ${target.name}` : "Transférer"}
          </BtnPrimary>
        </div>
      }
    >
      <div className="space-y-3 text-sm">
        <p className="text-gray-600">
          {amountLabel(order)} — compteur {order.meterNumber}
          {order.cityName ? ` (${order.cityName})` : ""}
          {order.agentName ? `, prise par ${order.agentName}` : ", dans la file"}. L’agent choisi la retrouve dans « Mes
          commandes », avec le son, même s’il est d’une autre ville.
        </p>
        {agents === null && !error ? <LoadingState message="Chargement des agents…" /> : null}
        {agents && agents.length === 0 ? (
          <p className="text-gray-500">Aucun agent Enka. Ajoutez le niveau d’accès « Courant Enka » dans Utilisateurs.</p>
        ) : null}
        {agents && agents.length > 0 ? (
          <div className="space-y-2">
            {agents.map((a) => (
              <label
                key={a.id}
                className={`flex cursor-pointer items-center gap-3 rounded-lg border px-3 py-2 ${
                  choice === a.id ? "border-[#6C63FF] bg-indigo-50" : "border-gray-200"
                }`}
              >
                <input type="radio" name="agent" checked={choice === a.id} onChange={() => setChoice(a.id)} />
                <span className="font-medium">{a.name}</span>
                <span className="ml-auto text-xs text-gray-500">
                  {a.cityName ?? "Toutes les villes"}
                  {a.id === order.agentUserId ? " · a la commande" : ""}
                </span>
              </label>
            ))}
          </div>
        ) : null}
        {error ? <ErrorBanner message={error} /> : null}
      </div>
    </Modal>
  );
}
