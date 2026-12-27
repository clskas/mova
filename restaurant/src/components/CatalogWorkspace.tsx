"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  fetchMenu,
  fetchProfile,
  formatCdf,
  mediaUrl,
  saveMenu,
  uploadMenuPhoto,
  type MenuCategory,
  type MenuItem,
} from "@/lib/api";
import { toUserErrorMessage } from "@/lib/user-messages";
import { ImageSourcePicker } from "@/components/ImageSourcePicker";
import { NumberField } from "@/components/NumberField";
import { COMMERCE_TYPE_LABELS_FR, parseCommerceType, type CommerceType } from "@/lib/commerce-type";
import { DUAL_CURRENCY_OFF, fetchMyDualCurrency, formatUsd, usdToCdf, type DualCurrency } from "@/lib/currency";

/** « 5 $ · 14 000 FC » for a dollar item, else the FC price. */
function priceLabel(item: MenuItem): string {
  return item.priceUsd != null && item.priceUsd > 0
    ? `${formatUsd(item.priceUsd)} · ${formatCdf(item.unitPriceCdf)}`
    : formatCdf(item.unitPriceCdf);
}

export type CatalogMode = "catalogue" | "stock" | "restrictions";

function newCategoryId(name: string) {
  const slug = name
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 24);
  return `cat-${slug || "cat"}-${Math.random().toString(36).slice(2, 7)}`;
}

function emptyItem(): MenuItem {
  return {
    name: "",
    unitPriceCdf: 1000,
    description: "",
    imageUrl: "",
    isAvailable: true,
    stockQty: null,
    ageRestricted: false,
    requiresPrescription: false,
  };
}

const COPY: Record<
  CatalogMode,
  { title: string; subtitle: (type: CommerceType) => string; publish: string }
> = {
  catalogue: {
    title: "Catalogue",
    subtitle: (t) =>
      t === "PHARMACY"
        ? "Produits et catégories de votre pharmacie"
        : "Produits et catégories visibles dans SENGA",
    publish: "Publier le catalogue",
  },
  stock: {
    title: "Stock",
    subtitle: () => "Quantités en stock (laissez vide = illimité)",
    publish: "Enregistrer le stock",
  },
  restrictions: {
    title: "Restrictions",
    subtitle: () => "Âge minimum et produits sous ordonnance",
    publish: "Enregistrer les restrictions",
  },
};

export function CatalogWorkspace({ mode }: { mode: CatalogMode }) {
  const [commerceType, setCommerceType] = useState<CommerceType>("SUPERMARKET");
  const [categories, setCategories] = useState<MenuCategory[]>([]);
  const [items, setItems] = useState<MenuItem[]>([]);
  const [draft, setDraft] = useState<MenuItem>(emptyItem);
  const [fx, setFx] = useState<DualCurrency>(DUAL_CURRENCY_OFF);
  useEffect(() => {
    let cancelled = false;
    void fetchMyDualCurrency().then((v) => {
      if (!cancelled) setFx(v);
    });
    return () => {
      cancelled = true;
    };
  }, []);
  const draftInUsd = fx.enabled && draft.priceUsd != null;
  const [newCatName, setNewCatName] = useState("");
  const [editIndex, setEditIndex] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [canOperate, setCanOperate] = useState(true);
  const persistTimer = useMemo(() => ({ id: null as ReturnType<typeof setTimeout> | null }), []);

  const copy = COPY[mode];

  const load = useCallback(async () => {
    setError(null);
    try {
      const [menu, profile] = await Promise.all([fetchMenu(), fetchProfile().catch(() => null)]);
      setItems(menu.menuItems ?? menu.catalog?.items ?? []);
      setCategories(menu.categories ?? menu.catalog?.categories ?? []);
      if (profile) {
        setCommerceType(parseCommerceType(profile.commerceType));
        setCanOperate(profile.canOperate !== false && profile.kycStatus !== "PENDING" && profile.kycStatus !== "REJECTED");
      }
    } catch (e) {
      setError(toUserErrorMessage(e, "Erreur de chargement"));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const categoryName = useMemo(() => {
    const map = new Map(categories.map((c) => [c.id, c.name]));
    return (id?: string) => (id ? map.get(id) : undefined);
  }, [categories]);

  function addCategory() {
    const name = newCatName.trim();
    if (!name) return;
    setCategories((prev) => [
      ...prev,
      { id: newCategoryId(name), name, sortOrder: prev.length },
    ]);
    setNewCatName("");
  }

  function removeCategory(id: string) {
    setCategories((prev) => prev.filter((c) => c.id !== id));
    setItems((prev) =>
      prev.map((item) => (item.categoryId === id ? { ...item, categoryId: undefined } : item)),
    );
  }

  function startEdit(index: number) {
    setEditIndex(index);
    setDraft({ ...items[index] });
    setMessage(null);
  }

  function cancelEdit() {
    setEditIndex(null);
    setDraft(emptyItem());
  }

  function applyDraft() {
    if (!canOperate) {
      setError("Votre compte doit être validé avant d'enregistrer des produits.");
      return;
    }
    const name = draft.name.trim();
    if (!name) {
      setError("Nom du produit requis");
      return;
    }
    const usd = draftInUsd ? Math.round(Number(draft.priceUsd) * 100) / 100 : 0;
    if (draftInUsd ? !(usd > 0) : !draft.unitPriceCdf || draft.unitPriceCdf <= 0) {
      setError("Prix invalide");
      return;
    }
    const { priceUsd: _dropUsd, ...rest } = draft;
    void _dropUsd;
    const next: MenuItem = {
      ...rest,
      ...(draftInUsd ? { priceUsd: usd } : {}),
      name,
      unitPriceCdf: draftInUsd ? usdToCdf(usd, fx.usdToCdfRate) : Math.round(draft.unitPriceCdf),
      stockQty:
        draft.stockQty === null || draft.stockQty === undefined || String(draft.stockQty) === ""
          ? null
          : Math.max(0, Math.round(Number(draft.stockQty))),
      ageRestricted: draft.ageRestricted === true,
      requiresPrescription: commerceType === "PHARMACY" ? draft.requiresPrescription === true : false,
    };
    const nextItems =
      editIndex != null
        ? items.map((item, i) => (i === editIndex ? next : item))
        : [...items, next];
    setItems(nextItems);
    setEditIndex(null);
    setDraft(emptyItem());
    setError(null);
    void persistItems(nextItems, categories, "Produit enregistré (disponible si coché « Disponible »).");
  }

  function removeItem(index: number) {
    const nextItems = items.filter((_, i) => i !== index);
    setItems(nextItems);
    if (editIndex === index) cancelEdit();
    if (canOperate) {
      void persistItems(nextItems, categories, "Produit retiré du catalogue.");
    }
  }

  function patchItem(index: number, patch: Partial<MenuItem>) {
    const nextItems = items.map((item, i) => (i === index ? { ...item, ...patch } : item));
    setItems(nextItems);
    if (!canOperate) return;
    if (persistTimer.id) clearTimeout(persistTimer.id);
    persistTimer.id = setTimeout(() => {
      void persistItems(nextItems, categories, "Modifications enregistrées.");
    }, 600);
  }

  async function handlePhoto(file: File) {
    if (!canOperate) return;
    setUploading(true);
    setError(null);
    try {
      const photoUrl = await uploadMenuPhoto(file);
      setDraft((d) => ({ ...d, imageUrl: photoUrl }));
    } catch (e) {
      setError(toUserErrorMessage(e, "Upload impossible"));
    } finally {
      setUploading(false);
    }
  }

  async function persistItems(
    nextItems: MenuItem[],
    nextCategories: MenuCategory[],
    okMessage: string,
  ) {
    if (!canOperate) return;
    setSaving(true);
    setError(null);
    setMessage(null);
    try {
      const result = await saveMenu(nextItems, nextCategories);
      setItems(result.menuItems ?? nextItems);
      setCategories(result.categories ?? nextCategories);
      setMessage(okMessage);
    } catch (e) {
      setError(toUserErrorMessage(e, "Échec enregistrement"));
      await load();
    } finally {
      setSaving(false);
    }
  }

  async function persist() {
    if (!canOperate) {
      setError("Votre compte doit être validé avant de publier.");
      return;
    }
    if (items.length === 0) {
      setError("Ajoutez au moins un produit");
      return;
    }
    await persistItems(items, categories, "Catalogue enregistré — visible dans l'app passager (produits disponibles).");
  }

  const showFullForm = mode === "catalogue";
  const showAgeRestriction = true;
  const showPrescription = commerceType === "PHARMACY";
  const showRestrictionFields =
    (mode === "catalogue" || mode === "restrictions") && (showAgeRestriction || showPrescription);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h2 className="text-xl font-bold">{copy.title}</h2>
          <p className="text-sm text-gray-500">
            {copy.subtitle(commerceType)} · {COMMERCE_TYPE_LABELS_FR[commerceType]}
          </p>
        </div>
        <button
          type="button"
          disabled={saving || loading || !canOperate}
          onClick={persist}
          className="px-5 py-2.5 rounded-xl bg-[#FF6B35] text-white text-sm font-medium disabled:opacity-60"
        >
          {saving ? "Enregistrement…" : copy.publish}
        </button>
      </div>

      {error && <div className="bg-red-50 border border-red-200 text-red-700 rounded-xl p-4 text-sm">{error}</div>}
      {message && <div className="bg-green-50 border border-green-200 text-green-800 rounded-xl p-4 text-sm">{message}</div>}
      {!canOperate && (
        <div className="bg-amber-50 border border-amber-200 text-amber-900 rounded-xl p-4 text-sm">
          Votre compte doit être validé. Ouvrez{" "}
          <a href="/dossier" className="underline font-medium">
            Mon dossier
          </a>
          .
        </div>
      )}

      {(mode === "catalogue" || mode === "stock") && (
        <div className="bg-white rounded-2xl border p-4 sm:p-5 space-y-3 min-w-0 overflow-hidden">
          <h3 className="font-semibold">Catégories</h3>
          <div className="flex flex-wrap gap-2">
            {categories.length === 0 && <p className="text-sm text-gray-400">Aucune catégorie</p>}
            {categories.map((cat) => (
              <span
                key={cat.id}
                className="inline-flex items-center gap-2 rounded-full bg-orange-50 border border-orange-100 px-3 py-1 text-sm"
              >
                {cat.name}
                {mode === "catalogue" && (
                  <button type="button" className="text-red-600 text-xs" onClick={() => removeCategory(cat.id)} disabled={!canOperate}>
                    ×
                  </button>
                )}
              </span>
            ))}
          </div>
          {mode === "catalogue" && (
            <div className="flex flex-col sm:flex-row gap-2 min-w-0">
              <input
                className="w-full min-w-0 flex-1 rounded-xl border p-3 text-sm"
                placeholder="Nouvelle catégorie (ex. Boissons)"
                value={newCatName}
                onChange={(e) => setNewCatName(e.target.value)}
              />
              <button
                type="button"
                disabled={!canOperate}
                onClick={addCategory}
                className="shrink-0 w-full sm:w-auto px-4 py-2.5 min-h-11 rounded-xl border text-sm disabled:opacity-60"
              >
                Ajouter
              </button>
            </div>
          )}
        </div>
      )}

      {showFullForm && (
        <div className="bg-white rounded-2xl border p-5 space-y-4">
          <h3 className="font-semibold">{editIndex != null ? "Modifier le produit" : "Ajouter un produit"}</h3>
          <div className="grid md:grid-cols-2 gap-4">
            <label className="block text-sm">
              <span className="text-gray-600">Nom</span>
              <input
                className="mt-1 w-full rounded-xl border p-3"
                value={draft.name}
                onChange={(e) => setDraft({ ...draft, name: e.target.value })}
              />
            </label>
            {fx.enabled && (
              <label className="block text-sm">
                <span className="text-gray-600">Monnaie du prix</span>
                <select
                  data-testid="item-price-currency"
                  className="mt-1 w-full rounded-xl border p-3"
                  value={draftInUsd ? "USD" : "CDF"}
                  onChange={(e) =>
                    setDraft(
                      e.target.value === "USD"
                        ? { ...draft, priceUsd: draft.priceUsd ?? 1 }
                        : (({ priceUsd: _u, ...r }) => { void _u; return r; })(draft),
                    )
                  }
                >
                  <option value="CDF">Francs congolais (FC)</option>
                  <option value="USD">Dollars américains ($)</option>
                </select>
              </label>
            )}
            {draftInUsd ? (
              <label className="block text-sm">
                <span className="text-gray-600">Prix ($)</span>
                <NumberField
                  min={0.01}
                  step="0.01"
                  emptyAsNull={false}
                  className="mt-1 w-full rounded-xl border p-3"
                  value={draft.priceUsd ?? 0}
                  onChange={(n) => setDraft({ ...draft, priceUsd: n == null ? 0 : n })}
                />
                <span className="text-xs text-gray-500">
                  Le client paie en FC : {formatCdf(usdToCdf(Number(draft.priceUsd ?? 0), fx.usdToCdfRate))} au taux
                  de 1 $ = {formatCdf(fx.usdToCdfRate)}, à régler dans Paramètres.
                </span>
              </label>
            ) : (
              <label className="block text-sm">
                <span className="text-gray-600">Prix (FC)</span>
                <NumberField
                  min={100}
                  emptyAsNull={false}
                  className="mt-1 w-full rounded-xl border p-3"
                  value={draft.unitPriceCdf}
                  onChange={(n) => setDraft({ ...draft, unitPriceCdf: n == null ? 0 : Math.round(n) })}
                />
              </label>
            )}
            <label className="block text-sm">
              <span className="text-gray-600">Catégorie</span>
              <select
                className="mt-1 w-full rounded-xl border p-3"
                value={draft.categoryId ?? ""}
                onChange={(e) => setDraft({ ...draft, categoryId: e.target.value || undefined })}
              >
                <option value="">— Sans catégorie —</option>
                {categories.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="block text-sm">
              <span className="text-gray-600">Stock (vide = illimité)</span>
              <NumberField
                min={0}
                emptyAsNull
                className="mt-1 w-full rounded-xl border p-3"
                value={draft.stockQty}
                onChange={(n) =>
                  setDraft({
                    ...draft,
                    stockQty: n == null ? null : Math.round(n),
                  })
                }
                placeholder="Illimité"
              />
            </label>
          </div>
          <label className="block text-sm">
            <span className="text-gray-600">Description</span>
            <input
              className="mt-1 w-full rounded-xl border p-3"
              value={draft.description ?? ""}
              onChange={(e) => setDraft({ ...draft, description: e.target.value })}
            />
          </label>
          {showRestrictionFields && (
            <div className="flex flex-wrap gap-4 text-sm">
              {showAgeRestriction && (
                <label className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={draft.ageRestricted === true}
                    onChange={(e) => setDraft({ ...draft, ageRestricted: e.target.checked })}
                  />
                  Restriction d&apos;âge
                </label>
              )}
              {showPrescription && (
                <label className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={draft.requiresPrescription === true}
                    onChange={(e) => setDraft({ ...draft, requiresPrescription: e.target.checked })}
                  />
                  Ordonnance requise
                </label>
              )}
            </div>
          )}
          <div className="flex flex-wrap items-center gap-4">
            <ImageSourcePicker
              disabled={!canOperate || uploading}
              onSelect={handlePhoto}
              label={uploading ? "Upload…" : "Photo"}
              accept="image/jpeg,image/png,image/webp"
            />
            {draft.imageUrl && (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={mediaUrl(draft.imageUrl) ?? ""} alt="" className="w-16 h-16 rounded-lg object-cover border" />
            )}
            <label className="flex items-center gap-2 text-sm ml-auto">
              <input
                type="checkbox"
                checked={draft.isAvailable !== false}
                onChange={(e) => setDraft({ ...draft, isAvailable: e.target.checked })}
              />
              Disponible
            </label>
          </div>
          <div className="flex flex-col sm:flex-row gap-2 min-w-0">
            <button type="button" disabled={!canOperate} onClick={applyDraft} className="px-4 py-2.5 min-h-11 rounded-xl bg-[#6C63FF] text-white text-sm disabled:opacity-60 w-full sm:w-auto shrink-0">
              {editIndex != null ? "Mettre à jour" : "Ajouter"}
            </button>
            {editIndex != null && (
              <button type="button" onClick={cancelEdit} className="px-4 py-2.5 min-h-11 rounded-xl border text-sm w-full sm:w-auto shrink-0">
                Annuler
              </button>
            )}
          </div>
        </div>
      )}

      {loading ? (
        <p className="text-gray-400 text-center py-8">Chargement…</p>
      ) : items.length === 0 ? (
        <p className="text-gray-400 text-center py-8 bg-white rounded-2xl border">Aucun produit</p>
      ) : mode === "stock" ? (
        <div className="bg-white rounded-2xl border overflow-hidden">
          <table className="w-full text-sm">
            <thead className="bg-orange-50 text-left">
              <tr>
                <th className="p-3 font-medium">Produit</th>
                <th className="p-3 font-medium">Catégorie</th>
                <th className="p-3 font-medium w-40">Stock</th>
                <th className="p-3 font-medium">Dispo.</th>
              </tr>
            </thead>
            <tbody>
              {items.map((item, index) => (
                <tr key={`${item.name}-${index}`} className="border-t">
                  <td className="p-3">
                    <p className="font-medium">{item.name}</p>
                    <p className="text-xs text-gray-500">{priceLabel(item)}</p>
                  </td>
                  <td className="p-3 text-gray-600">{categoryName(item.categoryId) ?? "—"}</td>
                  <td className="p-3">
                    <NumberField
                      min={0}
                      emptyAsNull
                      disabled={!canOperate}
                      className="w-full rounded-lg border p-2"
                      value={item.stockQty}
                      placeholder="∞"
                      onChange={(n) =>
                        patchItem(index, {
                          stockQty: n == null ? null : Math.round(n),
                        })
                      }
                    />
                  </td>
                  <td className="p-3">
                    <input
                      type="checkbox"
                      disabled={!canOperate}
                      checked={item.isAvailable !== false}
                      onChange={(e) => patchItem(index, { isAvailable: e.target.checked })}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : mode === "restrictions" ? (
        !showRestrictionFields ? (
          <p className="text-sm text-gray-500">Aucune restriction applicable pour ce type de commerce.</p>
        ) : (
        <div className="bg-white rounded-2xl border overflow-hidden">
          <table className="w-full text-sm">
            <thead className="bg-orange-50 text-left">
              <tr>
                <th className="p-3 font-medium">Produit</th>
                {showAgeRestriction && <th className="p-3 font-medium">Âge</th>}
                {showPrescription && <th className="p-3 font-medium">Ordonnance</th>}
              </tr>
            </thead>
            <tbody>
              {items.map((item, index) => (
                <tr key={`${item.name}-${index}`} className="border-t">
                  <td className="p-3">
                    <p className="font-medium">{item.name}</p>
                    <p className="text-xs text-gray-500">{priceLabel(item)}</p>
                  </td>
                  {showAgeRestriction && (
                    <td className="p-3">
                      <label className="inline-flex items-center gap-2">
                        <input
                          type="checkbox"
                          disabled={!canOperate}
                          checked={item.ageRestricted === true}
                          onChange={(e) => patchItem(index, { ageRestricted: e.target.checked })}
                        />
                        Restriction d&apos;âge
                      </label>
                    </td>
                  )}
                  {showPrescription && (
                    <td className="p-3">
                      <label className="inline-flex items-center gap-2">
                        <input
                          type="checkbox"
                          disabled={!canOperate}
                          checked={item.requiresPrescription === true}
                          onChange={(e) =>
                            patchItem(index, { requiresPrescription: e.target.checked })
                          }
                        />
                        Ordonnance
                      </label>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
          {showPrescription && (
            <p className="p-3 text-xs text-gray-500 border-t">
              Les produits sous ordonnance exigent une confirmation du client à la commande. SENGA ne vérifie pas
              l&apos;ordonnance médicale automatiquement.
            </p>
          )}
        </div>
        )
      ) : (
        <div className="grid sm:grid-cols-2 gap-4">
          {items.map((item, index) => (
            <div key={`${item.name}-${index}`} className="bg-white rounded-2xl border p-4 flex gap-3">
              <div className="w-16 h-16 shrink-0 rounded-xl bg-orange-50 border overflow-hidden flex items-center justify-center">
                {item.imageUrl ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={mediaUrl(item.imageUrl) ?? ""} alt="" className="w-full h-full object-cover" />
                ) : (
                  <span className="text-xl">📦</span>
                )}
              </div>
              <div className="flex-1 min-w-0">
                <p className="font-semibold truncate">{item.name}</p>
                <p className="text-[#6C63FF] text-sm">{priceLabel(item)}</p>
                <p className="text-xs text-gray-500 mt-1">
                  {categoryName(item.categoryId) ?? "Sans catégorie"}
                  {typeof item.stockQty === "number" ? ` · Stock ${item.stockQty}` : " · Illimité"}
                  {item.ageRestricted ? " · Âge" : ""}
                  {item.requiresPrescription ? " · Ordonnance" : ""}
                </p>
                <div className="flex gap-2 mt-2">
                  <button type="button" disabled={!canOperate} className="text-xs text-[#6C63FF] underline" onClick={() => startEdit(index)}>
                    Modifier
                  </button>
                  <button type="button" disabled={!canOperate} className="text-xs text-red-600 underline" onClick={() => removeItem(index)}>
                    Supprimer
                  </button>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
