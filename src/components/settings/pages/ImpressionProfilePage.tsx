import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Ban, Lock, MoreHorizontal, Pencil, Plus, RefreshCw, RotateCcw, Sparkles, Trash2, Unlock, X } from "lucide-react";
import { activeLocale, t } from "@/lib/i18n";
import { cn } from "@/lib/cn";
import { api, ApiError } from "@/state/store";
import {
  computeImpressionItemHeat,
  IMPRESSION_CATEGORIES,
  IMPRESSION_LIMITS,
  sortImpressionItemsByHeat,
  type ImpressionCategory,
  type ImpressionChangeOp,
  type ImpressionItem,
  type ImpressionProfileResponse,
  type ImpressionRefreshResponse,
} from "../../../../shared/impression-profile";
import {
  FIELD_EDGE,
  SETTINGS_INPUT,
  SettingRow,
  SettingsDisclosureRow,
  SettingsEmptyRow,
  SettingsGroup,
  SettingsRows,
  SettingsTag,
  Switch,
} from "../../SettingsPrimitives";
import { SettingsSkeletonRows } from "../SettingsStates";

const CATEGORY_TITLE_KEYS: Record<ImpressionCategory, Parameters<typeof t>[0]> = {
  personality: "settings.impression.cat.personality.title",
  interests: "settings.impression.cat.interests.title",
  habits: "settings.impression.cat.habits.title",
  workStyle: "settings.impression.cat.workStyle.title",
  recentFocus: "settings.impression.cat.recentFocus.title",
};

const CATEGORY_DESC_KEYS: Record<ImpressionCategory, Parameters<typeof t>[0]> = {
  personality: "settings.impression.cat.personality.desc",
  interests: "settings.impression.cat.interests.desc",
  habits: "settings.impression.cat.habits.desc",
  workStyle: "settings.impression.cat.workStyle.desc",
  recentFocus: "settings.impression.cat.recentFocus.desc",
};

function formatTimestamp(iso: string | null | undefined): string {
  if (!iso) return t("settings.impression.neverUpdated");
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return iso;
  try {
    return new Intl.DateTimeFormat(activeLocale(), {
      dateStyle: "medium",
      timeStyle: "short",
    }).format(parsed);
  } catch {
    return new Date(parsed).toLocaleString();
  }
}

function errorMessage(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error && error.message) return error.message;
  return String(error);
}

type NoticeState = {
  tone: "info" | "success" | "warning" | "danger";
  text: string;
};

const NOTICE_STYLE: Record<NoticeState["tone"], string> = {
  info: "bg-ink/[0.04] text-ink-secondary",
  success: "bg-success/10 text-ink",
  warning: "bg-warning/10 text-ink",
  danger: "bg-danger/10 text-danger",
};

export function ImpressionProfilePage() {
  const [state, setState] = useState<ImpressionProfileResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [toggling, setToggling] = useState(false);
  const [refreshPending, setRefreshPending] = useState(false);
  const [cooldownMs, setCooldownMs] = useState(0);
  const [notice, setNotice] = useState<NoticeState | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const [addingCategory, setAddingCategory] = useState<ImpressionCategory | null>(null);
  const [addDraft, setAddDraft] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState("");
  const [menuItemId, setMenuItemId] = useState<string | null>(null);

  const [dormantOpen, setDormantOpen] = useState(false);
  const [changelogOpen, setChangelogOpen] = useState(false);
  const [excludedOpen, setExcludedOpen] = useState(false);

  const addInputRef = useRef<HTMLInputElement>(null);
  const editInputRef = useRef<HTMLInputElement>(null);

  const applyResponse = useCallback((next: ImpressionProfileResponse) => {
    setState(next);
    setCooldownMs(Math.max(0, next.cooldownRemainingMs ?? 0));
  }, []);

  const fetchProfile = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const next = await api<ImpressionProfileResponse>("/api/impression-profile");
      applyResponse(next);
    } catch (error) {
      setLoadError(errorMessage(error));
    } finally {
      setLoading(false);
    }
  }, [applyResponse]);

  useEffect(() => {
    void fetchProfile();
  }, [fetchProfile]);

  useEffect(() => {
    if (cooldownMs <= 0) return;
    const timer = window.setInterval(() => {
      setCooldownMs((prev) => Math.max(0, prev - 1000));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [cooldownMs > 0]);

  useEffect(() => {
    if (addingCategory) addInputRef.current?.focus();
  }, [addingCategory]);

  useEffect(() => {
    if (editingId) editInputRef.current?.focus();
  }, [editingId]);

  useEffect(() => {
    if (!menuItemId) return;
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest(`[data-impression-menu-root="${menuItemId}"]`)) return;
      setMenuItemId(null);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMenuItemId(null);
    };
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [menuItemId]);

  const { itemsByCategory, dormantItems } = useMemo(() => {
    const grouped: Record<ImpressionCategory, ImpressionItem[]> = {
      personality: [],
      interests: [],
      habits: [],
      workStyle: [],
      recentFocus: [],
    };
    const dormant: ImpressionItem[] = [];
    const activeDays = state?.profile?.activeDays;
    for (const item of state?.profile?.items ?? []) {
      if (item.dormantSince) {
        dormant.push(item);
      } else if (item.category in grouped) {
        grouped[item.category].push(item);
      }
    }
    for (const category of IMPRESSION_CATEGORIES) {
      grouped[category] = sortImpressionItemsByHeat(grouped[category], activeDays);
    }
    dormant.sort((a, b) => (b.dormantSince ?? "").localeCompare(a.dormantSince ?? ""));
    return { itemsByCategory: grouped, dormantItems: dormant };
  }, [state?.profile?.items, state?.profile?.activeDays]);

  const handleToggleEnabled = async () => {
    if (!state?.profile || toggling) return;
    setToggling(true);
    setNotice(null);
    try {
      const next = await api<ImpressionProfileResponse>("/api/impression-profile/settings", {
        method: "PATCH",
        body: JSON.stringify({ enabled: !state.profile.enabled }),
      });
      applyResponse(next);
    } catch (error) {
      setNotice({ tone: "danger", text: t("settings.impression.actionFailed", { error: errorMessage(error) }) });
    } finally {
      setToggling(false);
    }
  };

  const handleRefresh = async () => {
    if (!state || refreshPending || state.refreshing || !state.helperConfigured || cooldownMs > 0) return;
    setRefreshPending(true);
    setNotice(null);
    try {
      const res = await api<ImpressionRefreshResponse>("/api/impression-profile/refresh", {
        method: "POST",
        body: JSON.stringify({}),
      });
      applyResponse(res.state);
      if (res.changed) {
        setNotice({
          tone: "success",
          text: res.summary || t("settings.impression.refreshChanged", { count: res.opsCount }),
        });
      } else {
        const mappedReason = res.skippedReason === "no_new_messages"
          ? "暂无新的实质对话内容"
          : res.skippedReason === "no_substantive_changes"
            ? "暂无新的实质变化"
            : "";
        setNotice({
          tone: "info",
          text: res.summary || mappedReason || t("settings.impression.refreshNoChanges"),
        });
      }
    } catch (error) {
      if (error instanceof ApiError && error.status === 429) {
        const retryMs = typeof error.body?.retryAfterMs === "number"
          ? error.body.retryAfterMs
          : IMPRESSION_LIMITS.manualCooldownMs;
        setCooldownMs(Math.max(1000, retryMs));
        setNotice({
          tone: "warning",
          text: t("settings.impression.cooldownWait", { seconds: Math.max(1, Math.ceil(retryMs / 1000)) }),
        });
      } else {
        setNotice({
          tone: "danger",
          text: t("settings.impression.refreshFailed", { error: errorMessage(error) }),
        });
      }
    } finally {
      setRefreshPending(false);
    }
  };

  const handleAddItem = async (category: ImpressionCategory) => {
    const trimmed = addDraft.trim();
    if (!trimmed || busyId) return;
    setBusyId(`add:${category}`);
    setNotice(null);
    try {
      const next = await api<ImpressionProfileResponse>("/api/impression-profile/items", {
        method: "POST",
        body: JSON.stringify({ category, text: trimmed }),
      });
      applyResponse(next);
      setAddingCategory(null);
      setAddDraft("");
    } catch (error) {
      setNotice({ tone: "danger", text: t("settings.impression.actionFailed", { error: errorMessage(error) }) });
    } finally {
      setBusyId(null);
    }
  };

  const handleSaveEdit = async (item: ImpressionItem) => {
    const trimmed = editDraft.trim();
    if (!trimmed || busyId) return;
    if (trimmed === item.text) {
      setEditingId(null);
      setEditDraft("");
      return;
    }
    setBusyId(item.id);
    setNotice(null);
    try {
      const next = await api<ImpressionProfileResponse>(`/api/impression-profile/items/${encodeURIComponent(item.id)}`, {
        method: "PATCH",
        body: JSON.stringify({ text: trimmed }),
      });
      applyResponse(next);
      setEditingId(null);
      setEditDraft("");
    } catch (error) {
      setNotice({ tone: "danger", text: t("settings.impression.actionFailed", { error: errorMessage(error) }) });
    } finally {
      setBusyId(null);
    }
  };

  const handleToggleLock = async (item: ImpressionItem) => {
    if (busyId) return;
    setBusyId(item.id);
    setNotice(null);
    try {
      const next = await api<ImpressionProfileResponse>(`/api/impression-profile/items/${encodeURIComponent(item.id)}`, {
        method: "PATCH",
        body: JSON.stringify({ locked: !item.locked }),
      });
      applyResponse(next);
    } catch (error) {
      setNotice({ tone: "danger", text: t("settings.impression.actionFailed", { error: errorMessage(error) }) });
    } finally {
      setBusyId(null);
    }
  };

  const handleDeleteItem = async (item: ImpressionItem, exclude: boolean = false) => {
    if (busyId) return;
    setMenuItemId(null);
    setBusyId(item.id);
    setNotice(null);
    try {
      const query = exclude ? "?exclude=true" : "?exclude=false";
      const next = await api<ImpressionProfileResponse>(
        `/api/impression-profile/items/${encodeURIComponent(item.id)}${query}`,
        { method: "DELETE" },
      );
      applyResponse(next);
      if (editingId === item.id) {
        setEditingId(null);
        setEditDraft("");
      }
    } catch (error) {
      setNotice({ tone: "danger", text: t("settings.impression.actionFailed", { error: errorMessage(error) }) });
    } finally {
      setBusyId(null);
    }
  };

  const handleResurrectItem = async (item: ImpressionItem) => {
    if (busyId) return;
    setBusyId(`resurrect:${item.id}`);
    setNotice(null);
    try {
      const next = await api<ImpressionProfileResponse>(
        `/api/impression-profile/items/${encodeURIComponent(item.id)}/resurrect`,
        {
          method: "POST",
          body: JSON.stringify({}),
        },
      );
      applyResponse(next);
    } catch (error) {
      setNotice({ tone: "danger", text: t("settings.impression.actionFailed", { error: errorMessage(error) }) });
    } finally {
      setBusyId(null);
    }
  };

  const handleRestoreExcluded = async (id: string) => {
    if (busyId) return;
    setBusyId(`restore:${id}`);
    setNotice(null);
    try {
      const next = await api<ImpressionProfileResponse>(`/api/impression-profile/excluded/${encodeURIComponent(id)}/restore`, {
        method: "POST",
        body: JSON.stringify({ restoreItem: true }),
      });
      applyResponse(next);
    } catch (error) {
      setNotice({ tone: "danger", text: t("settings.impression.actionFailed", { error: errorMessage(error) }) });
    } finally {
      setBusyId(null);
    }
  };

  const handleRemoveExcluded = async (id: string) => {
    if (busyId) return;
    setBusyId(`unexclude:${id}`);
    setNotice(null);
    try {
      const next = await api<ImpressionProfileResponse>(`/api/impression-profile/excluded/${encodeURIComponent(id)}`, {
        method: "DELETE",
      });
      applyResponse(next);
    } catch (error) {
      setNotice({ tone: "danger", text: t("settings.impression.actionFailed", { error: errorMessage(error) }) });
    } finally {
      setBusyId(null);
    }
  };

  if (loading && !state) {
    return (
      <div data-impression-profile-page="" className="flex min-w-0 flex-col gap-6">
        <SettingsGroup block="control">
          <SettingsRows>
            <SettingsSkeletonRows />
          </SettingsRows>
        </SettingsGroup>
      </div>
    );
  }

  if (loadError && !state) {
    return (
      <div data-impression-profile-page="" className="flex min-w-0 flex-col gap-6">
        <SettingsGroup block="control">
          <SettingsRows>
            <div role="alert" className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
              <div className="min-w-0 flex-1">
                <div className="text-[14px] leading-5 text-ink">{t("settings.impression.loadFailed")}</div>
                <div className="mt-0.5 break-words text-[13px] leading-[18px] text-ink-secondary">{loadError}</div>
              </div>
              <button type="button" className="ui-button shrink-0" onClick={() => void fetchProfile()}>
                {t("settings.state.tryAgain")}
              </button>
            </div>
          </SettingsRows>
        </SettingsGroup>
      </div>
    );
  }

  if (!state?.available || !state.profile) {
    return (
      <div data-impression-profile-page="" className="flex min-w-0 flex-col gap-6">
        <SettingsGroup block="control">
          <SettingsRows>
            <SettingRow
              title={t("settings.impression.unavailableTitle")}
              subtitle={t("settings.impression.unavailableDesc")}
            >
              {null}
            </SettingRow>
          </SettingsRows>
        </SettingsGroup>
      </div>
    );
  }

  const profile = state.profile;
  const botLabel = state.botName || state.botId || "Master";
  const isRefreshing = refreshPending || state.refreshing;
  const cooldownSeconds = Math.ceil(cooldownMs / 1000);
  const refreshDisabled = isRefreshing || !state.helperConfigured || cooldownSeconds > 0;
  const refreshLabel = isRefreshing
    ? t("settings.impression.refreshing")
    : cooldownSeconds > 0
      ? t("settings.impression.refreshCooldown", { seconds: cooldownSeconds })
      : t("settings.impression.refreshNow");

  return (
    <div data-impression-profile-page="" className="flex min-w-0 flex-col gap-6">
      <SettingsGroup block="control">
        <SettingsRows>
          <SettingRow
            title={t("settings.impression.controlTitle")}
            tag={t("settings.impression.ownerBadge", { bot: botLabel })}
            subtitle={t("settings.impression.privacyNote", { bot: botLabel })}
          >
            <Switch
              checked={profile.enabled}
              disabled={toggling}
              aria-label={t("settings.impression.controlTitle")}
              data-impression-enabled-switch=""
              onClick={() => void handleToggleEnabled()}
            />
          </SettingRow>

          <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px] leading-[18px] text-ink-secondary">
                <span data-impression-last-updated="">
                  {t("settings.impression.lastUpdated", { time: formatTimestamp(profile.updatedAt) })}
                </span>
                {state.helperConfigured && state.helperModel && (
                  <span data-impression-helper-model="" className="truncate text-ink-tertiary">
                    {t("settings.impression.helperModel", { model: state.helperModel })}
                  </span>
                )}
              </div>
              {!state.helperConfigured && (
                <p data-impression-helper-missing="" className="text-[12px] leading-4 text-warning">
                  {t("settings.impression.helperMissing")}
                </p>
              )}
            </div>

            <button
              type="button"
              data-impression-refresh=""
              disabled={refreshDisabled}
              onClick={() => void handleRefresh()}
              className={cn(
                "ui-button inline-flex shrink-0 items-center gap-1.5",
                !refreshDisabled && "ui-button-primary",
              )}
            >
              <RefreshCw
                size={13}
                aria-hidden="true"
                className={cn(isRefreshing && "animate-spin motion-reduce:animate-none")}
              />
              <span>{refreshLabel}</span>
            </button>
          </div>

          {notice && (
            <div
              role="status"
              data-impression-refresh-notice=""
              className={cn("px-4 py-2 text-[13px] leading-[18px] break-words", NOTICE_STYLE[notice.tone])}
            >
              {notice.text}
            </div>
          )}
        </SettingsRows>
      </SettingsGroup>

      <SettingsGroup label={t("settings.impression.tagsTitle")} block="tags">
        <SettingsRows>
          {profile.tags.length > 0 ? (
            <div data-impression-tags="" className="flex flex-wrap items-center gap-2 px-4 py-3">
              {profile.tags.map((tag) => (
                <span
                  key={tag}
                  data-impression-tag=""
                  className={cn(
                    "inline-flex max-w-full items-center rounded-full bg-ink/[0.04] px-3 py-1 text-[12px] leading-4 text-ink break-words",
                    FIELD_EDGE,
                  )}
                >
                  {tag}
                </span>
              ))}
            </div>
          ) : (
            <SettingsEmptyRow>{t("settings.impression.tagsEmpty")}</SettingsEmptyRow>
          )}
        </SettingsRows>
      </SettingsGroup>

      {IMPRESSION_CATEGORIES.map((category) => {
        const items = itemsByCategory[category];
        const isAdding = addingCategory === category;
        const atLimit = items.length >= IMPRESSION_LIMITS.maxItemsPerCategory;
        return (
          <SettingsGroup
            key={category}
            block={category}
            label={t(CATEGORY_TITLE_KEYS[category])}
            description={t(CATEGORY_DESC_KEYS[category])}
            actions={
              <div className="flex items-center gap-2">
                <span className="text-[12px] leading-4 tabular-nums text-ink-tertiary">
                  {t("settings.impression.categoryLimit", {
                    count: items.length,
                    max: IMPRESSION_LIMITS.maxItemsPerCategory,
                  })}
                </span>
                <button
                  type="button"
                  data-impression-add={category}
                  disabled={atLimit || isAdding || Boolean(busyId)}
                  onClick={() => {
                    setAddingCategory(category);
                    setAddDraft("");
                    setEditingId(null);
                  }}
                  className="settings-quiet inline-flex cursor-pointer items-center gap-1 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <Plus size={13} aria-hidden="true" />
                  <span>{t("settings.impression.add").replace(/^\+\s*/, "")}</span>
                </button>
              </div>
            }
          >
            <SettingsRows>
              {isAdding && (
                <form
                  data-impression-add-form={category}
                  onSubmit={(event) => {
                    event.preventDefault();
                    void handleAddItem(category);
                  }}
                  className="flex flex-col gap-2 px-4 py-3"
                >
                  <input
                    ref={addInputRef}
                    type="text"
                    value={addDraft}
                    maxLength={IMPRESSION_LIMITS.maxItemTextLength}
                    data-impression-add-input={category}
                    placeholder={t("settings.impression.addPlaceholder")}
                    onChange={(event) => setAddDraft(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Escape") {
                        setAddingCategory(null);
                        setAddDraft("");
                      }
                    }}
                    className={SETTINGS_INPUT}
                  />
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[12px] leading-4 tabular-nums text-ink-tertiary">
                      {addDraft.length}/{IMPRESSION_LIMITS.maxItemTextLength}
                    </span>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        className="settings-quiet cursor-pointer"
                        onClick={() => {
                          setAddingCategory(null);
                          setAddDraft("");
                        }}
                      >
                        {t("settings.impression.cancel")}
                      </button>
                      <button
                        type="submit"
                        data-impression-add-save={category}
                        disabled={!addDraft.trim() || Boolean(busyId)}
                        className="ui-button ui-button-primary"
                      >
                        {t("settings.impression.save")}
                      </button>
                    </div>
                  </div>
                </form>
              )}

              {items.length === 0 && !isAdding ? (
                <SettingsEmptyRow>{t("settings.impression.catEmpty")}</SettingsEmptyRow>
              ) : (
                items.map((item) => {
                  const isEditing = editingId === item.id;
                  const isBusy = busyId === item.id;
                  const heat = computeImpressionItemHeat(item, profile.activeDays);
                  const menuOpen = menuItemId === item.id;
                  if (isEditing) {
                    return (
                      <form
                        key={item.id}
                        data-impression-edit-form={item.id}
                        onSubmit={(event) => {
                          event.preventDefault();
                          void handleSaveEdit(item);
                        }}
                        className="flex flex-col gap-2 px-4 py-3"
                      >
                        <input
                          ref={editInputRef}
                          type="text"
                          value={editDraft}
                          maxLength={IMPRESSION_LIMITS.maxItemTextLength}
                          data-impression-edit-input={item.id}
                          onChange={(event) => setEditDraft(event.target.value)}
                          onKeyDown={(event) => {
                            if (event.key === "Escape") {
                              setEditingId(null);
                              setEditDraft("");
                            }
                          }}
                          className={SETTINGS_INPUT}
                        />
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="text-[12px] leading-4 tabular-nums text-ink-tertiary">
                            {editDraft.length}/{IMPRESSION_LIMITS.maxItemTextLength}
                          </span>
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              className="settings-quiet cursor-pointer"
                              onClick={() => {
                                setEditingId(null);
                                setEditDraft("");
                              }}
                            >
                              {t("settings.impression.cancel")}
                            </button>
                            <button
                              type="submit"
                              data-impression-edit-save={item.id}
                              disabled={!editDraft.trim() || Boolean(busyId)}
                              className="ui-button ui-button-primary"
                            >
                              {t("settings.impression.save")}
                            </button>
                          </div>
                        </div>
                      </form>
                    );
                  }
                  return (
                    <div
                      key={item.id}
                      data-impression-item={item.id}
                      data-impression-category={category}
                      className="flex min-h-11 flex-wrap items-start justify-between gap-2 px-4 py-3"
                    >
                      <div className="flex min-w-0 flex-1 flex-col gap-1">
                        <p className="text-[14px] leading-5 text-ink break-words">{item.text}</p>
                        <div className="flex flex-wrap items-center gap-2 text-[11px] leading-4 text-ink-tertiary">
                          <HeatBadge itemId={item.id} heat={heat} />
                          <span>
                            {item.source === "manual"
                              ? t("settings.impression.sourceManual")
                              : t("settings.impression.sourceAuto")}
                          </span>
                          {item.locked && (
                            <span
                              data-impression-locked-badge={item.id}
                              className="inline-flex items-center gap-1 rounded-full bg-accent/10 px-2 py-0.5 font-medium text-accent-text"
                            >
                              <Lock size={10} aria-hidden="true" />
                              <span>{t("settings.impression.locked")}</span>
                            </span>
                          )}
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-1 self-center">
                        <button
                          type="button"
                          data-impression-edit={item.id}
                          aria-label={t("settings.impression.edit")}
                          title={t("settings.impression.edit")}
                          disabled={isBusy}
                          onClick={() => {
                            setMenuItemId(null);
                            setEditingId(item.id);
                            setEditDraft(item.text);
                            setAddingCategory(null);
                          }}
                          className="ui-icon-button size-7 cursor-pointer rounded-lg text-ink-secondary hover:bg-ink/[0.06] hover:text-ink"
                        >
                          <Pencil size={14} aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          data-impression-lock={item.id}
                          aria-pressed={item.locked}
                          aria-label={item.locked ? t("settings.impression.unlock") : t("settings.impression.lock")}
                          title={item.locked ? t("settings.impression.unlock") : t("settings.impression.lock")}
                          disabled={isBusy}
                          onClick={() => void handleToggleLock(item)}
                          className={cn(
                            "ui-icon-button size-7 cursor-pointer rounded-lg hover:bg-ink/[0.06]",
                            item.locked ? "text-accent-text" : "text-ink-secondary hover:text-ink",
                          )}
                        >
                          {item.locked ? <Lock size={14} aria-hidden="true" /> : <Unlock size={14} aria-hidden="true" />}
                        </button>
                        <button
                          type="button"
                          data-impression-delete={item.id}
                          aria-label={t("settings.impression.forgetTooltip")}
                          title={t("settings.impression.forgetTooltip")}
                          disabled={isBusy}
                          onClick={() => void handleDeleteItem(item, false)}
                          className="ui-icon-button size-7 cursor-pointer rounded-lg text-ink-secondary hover:bg-ink/[0.06] hover:text-danger"
                        >
                          <Trash2 size={14} aria-hidden="true" />
                        </button>
                        <div className="relative" data-impression-menu-root={item.id}>
                          <button
                            type="button"
                            data-impression-more={item.id}
                            aria-haspopup="menu"
                            aria-expanded={menuOpen}
                            aria-label={t("settings.impression.moreActions")}
                            title={t("settings.impression.moreActions")}
                            disabled={isBusy}
                            onClick={() => setMenuItemId((prev) => (prev === item.id ? null : item.id))}
                            className="ui-icon-button size-7 cursor-pointer rounded-lg text-ink-secondary hover:bg-ink/[0.06] hover:text-ink"
                          >
                            <MoreHorizontal size={14} aria-hidden="true" />
                          </button>
                          {menuOpen && (
                            <div
                              role="menu"
                              data-impression-more-menu={item.id}
                              className={cn("absolute right-0 top-full z-20 mt-1 w-48 rounded-xl bg-card p-1 shadow-lg", FIELD_EDGE)}
                            >
                              <button
                                type="button"
                                role="menuitem"
                                data-impression-never-remember={item.id}
                                disabled={isBusy}
                                onClick={() => void handleDeleteItem(item, true)}
                                className="flex w-full cursor-pointer flex-col items-start gap-0.5 rounded-lg px-2 py-1.5 text-left hover:bg-danger/10"
                              >
                                <span className="inline-flex items-center gap-1.5 text-[13px] font-medium leading-[18px] text-danger">
                                  <Ban size={13} aria-hidden="true" />
                                  <span>{t("settings.impression.neverRemember")}</span>
                                </span>
                                <span className="text-[11px] leading-4 text-ink-tertiary">
                                  {t("settings.impression.neverRememberHint")}
                                </span>
                              </button>
                            </div>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })
              )}
            </SettingsRows>
          </SettingsGroup>
        );
      })}

      <SettingsDisclosureRow
        id="impression-dormant"
        block="dormant"
        title={t("settings.impression.dormantTitle")}
        subtitle={t("settings.impression.dormantSubtitle")}
        trailing={String(dormantItems.length)}
        open={dormantOpen}
        onToggle={() => setDormantOpen((prev) => !prev)}
      >
        {dormantItems.length === 0 ? (
          <SettingsEmptyRow>{t("settings.impression.dormantEmpty")}</SettingsEmptyRow>
        ) : (
          dormantItems.map((item) => {
            const isBusy = busyId === item.id || busyId === `resurrect:${item.id}`;
            return (
              <div
                key={item.id}
                data-impression-dormant-entry={item.id}
                className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 opacity-80"
              >
                <div className="flex min-w-0 flex-1 flex-col gap-1">
                  <p className="text-[13px] leading-[18px] text-ink-secondary break-words">{item.text}</p>
                  <div className="flex flex-wrap items-center gap-2 text-[11px] leading-4 text-ink-tertiary">
                    {item.category in CATEGORY_TITLE_KEYS && (
                      <span>{t(CATEGORY_TITLE_KEYS[item.category])}</span>
                    )}
                    {item.dormantSince && (
                      <span>{t("settings.impression.dormantSince", { date: item.dormantSince })}</span>
                    )}
                  </div>
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-2">
                  <button
                    type="button"
                    data-impression-resurrect={item.id}
                    disabled={Boolean(busyId) || isBusy}
                    onClick={() => void handleResurrectItem(item)}
                    className="ui-button inline-flex items-center gap-1"
                  >
                    <Sparkles size={12} aria-hidden="true" />
                    <span>{t("settings.impression.resurrect")}</span>
                  </button>
                  <button
                    type="button"
                    data-impression-dormant-forget={item.id}
                    disabled={Boolean(busyId) || isBusy}
                    onClick={() => void handleDeleteItem(item, false)}
                    className="settings-quiet inline-flex cursor-pointer items-center gap-1"
                  >
                    <span>{t("settings.impression.forget")}</span>
                  </button>
                  <button
                    type="button"
                    data-impression-dormant-never-remember={item.id}
                    disabled={Boolean(busyId) || isBusy}
                    onClick={() => void handleDeleteItem(item, true)}
                    className="settings-quiet inline-flex cursor-pointer items-center gap-1 text-danger"
                  >
                    <span>{t("settings.impression.neverRemember")}</span>
                  </button>
                </div>
              </div>
            );
          })
        )}
      </SettingsDisclosureRow>

      <SettingsDisclosureRow
        id="impression-changelog"
        block="changelog"
        title={t("settings.impression.changelogTitle")}
        subtitle={t("settings.impression.changelogSubtitle", { max: IMPRESSION_LIMITS.maxChangelogEntries })}
        trailing={String(profile.changelog.length)}
        open={changelogOpen}
        onToggle={() => setChangelogOpen((prev) => !prev)}
      >
        {profile.changelog.length === 0 ? (
          <SettingsEmptyRow>{t("settings.impression.changelogEmpty")}</SettingsEmptyRow>
        ) : (
          profile.changelog.map((record) => (
            <div
              key={record.id}
              data-impression-changelog-entry={record.id}
              className="flex flex-col gap-2 px-4 py-3"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <SettingsTag>
                    {record.trigger === "manual"
                      ? t("settings.impression.triggerManual")
                      : t("settings.impression.triggerAuto")}
                  </SettingsTag>
                  <span className="text-[12px] leading-4 text-ink-secondary">
                    {formatTimestamp(record.at)}
                  </span>
                </div>
                {record.summary && (
                  <span className="text-[12px] leading-4 text-ink-secondary break-words">
                    {record.summary}
                  </span>
                )}
              </div>
              <div className="flex flex-col gap-2">
                {record.ops.map((op, idx) => (
                  <ChangelogOpRow key={`${record.id}:${op.itemId}:${idx}`} op={op} />
                ))}
              </div>
            </div>
          ))
        )}
      </SettingsDisclosureRow>

      <SettingsDisclosureRow
        id="impression-excluded"
        block="excluded"
        title={t("settings.impression.excludedTitle")}
        subtitle={t("settings.impression.excludedSubtitle")}
        trailing={String(profile.excluded.length)}
        open={excludedOpen}
        onToggle={() => setExcludedOpen((prev) => !prev)}
      >
        {profile.excluded.length === 0 ? (
          <SettingsEmptyRow>{t("settings.impression.excludedEmpty")}</SettingsEmptyRow>
        ) : (
          profile.excluded.map((entry) => (
            <div
              key={entry.id}
              data-impression-excluded-entry={entry.id}
              className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
            >
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <p className="text-[13px] leading-[18px] text-ink break-words">{entry.text}</p>
                <div className="flex flex-wrap items-center gap-2 text-[11px] leading-4 text-ink-tertiary">
                  {entry.category && entry.category in CATEGORY_TITLE_KEYS && (
                    <span>{t(CATEGORY_TITLE_KEYS[entry.category])}</span>
                  )}
                  <span>{formatTimestamp(entry.excludedAt)}</span>
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <button
                  type="button"
                  data-impression-restore={entry.id}
                  disabled={Boolean(busyId)}
                  onClick={() => void handleRestoreExcluded(entry.id)}
                  className="ui-button inline-flex items-center gap-1"
                >
                  <RotateCcw size={12} aria-hidden="true" />
                  <span>{t("settings.impression.restore")}</span>
                </button>
                <button
                  type="button"
                  data-impression-unexclude={entry.id}
                  disabled={Boolean(busyId)}
                  onClick={() => void handleRemoveExcluded(entry.id)}
                  className="settings-quiet inline-flex cursor-pointer items-center gap-1"
                >
                  <X size={12} aria-hidden="true" />
                  <span>{t("settings.impression.removeExclusion")}</span>
                </button>
              </div>
            </div>
          ))
        )}
      </SettingsDisclosureRow>
    </div>
  );
}

function HeatBadge({
  itemId,
  heat,
}: {
  itemId: string;
  heat: ReturnType<typeof computeImpressionItemHeat>;
}) {
  if (heat.status === "permanent") {
    return (
      <span
        data-impression-heat-badge={itemId}
        data-impression-heat-status="permanent"
        className="inline-flex items-center rounded-full bg-ink/[0.06] px-2 py-0.5 font-medium text-ink-secondary"
      >
        {t("settings.impression.heatPermanent")}
      </span>
    );
  }
  if (heat.status === "cooling") {
    return (
      <span
        data-impression-heat-badge={itemId}
        data-impression-heat-status="cooling"
        className="inline-flex items-center rounded-full bg-warning/15 px-2 py-0.5 font-medium text-warning"
      >
        {t("settings.impression.heatCooling", { days: heat.missedActiveDays })}
      </span>
    );
  }
  return (
    <span
      data-impression-heat-badge={itemId}
      data-impression-heat-status="active"
      className="inline-flex items-center rounded-full bg-success/15 px-2 py-0.5 font-medium text-success"
    >
      {t("settings.impression.heatActive")}
    </span>
  );
}

function ChangelogOpRow({ op }: { op: ImpressionChangeOp }) {
  const categoryLabel = op.category in CATEGORY_TITLE_KEYS
    ? t(CATEGORY_TITLE_KEYS[op.category])
    : op.category;

  const badge = op.op === "add"
    ? { label: t("settings.impression.opAdd"), cls: "bg-success/15 text-success" }
    : op.op === "update"
      ? { label: t("settings.impression.opUpdate"), cls: "bg-accent/15 text-accent-text" }
      : { label: t("settings.impression.opRemove"), cls: "bg-danger/15 text-danger" };

  return (
    <div
      data-impression-op={op.op}
      className={cn("flex flex-col gap-1 rounded-lg bg-ink/[0.03] px-3 py-2", FIELD_EDGE)}
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className={cn("inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium leading-4", badge.cls)}>
          {badge.label}
        </span>
        <span className="text-[12px] leading-4 text-ink-secondary">{categoryLabel}</span>
      </div>
      {op.op === "update" ? (
        <div className="flex flex-col gap-1 text-[13px] leading-[18px]">
          {op.before && (
            <span data-impression-op-before="" className="text-ink-tertiary line-through break-words">
              {op.before}
            </span>
          )}
          {op.after && (
            <span data-impression-op-after="" className="rounded bg-accent/10 px-1.5 py-0.5 font-medium text-ink break-words">
              {op.after}
            </span>
          )}
        </div>
      ) : op.op === "add" ? (
        <p data-impression-op-after="" className="text-[13px] leading-[18px] text-ink break-words">
          {op.after ?? ""}
        </p>
      ) : (
        <p data-impression-op-before="" className="text-[13px] leading-[18px] text-ink-tertiary line-through break-words">
          {op.before ?? ""}
        </p>
      )}
      {op.reason && (
        <p className="text-[12px] leading-4 text-ink-secondary break-words">{op.reason}</p>
      )}
    </div>
  );
}
