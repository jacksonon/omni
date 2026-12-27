/**
 * TUI 模型 Picker 的数据变换（对标 OpenCode `packages/tui/src/component/dialog-model.tsx`
 * 与 `model-preference.ts`）：
 * - 搜索：按空白分词，provider/model、显示名、provider 名全部参与大小写不敏感匹配；
 *   有搜索词时不再显示分组，命中收藏的模型优先（OpenCode prioritizeFavorites）
 * - 无搜索词：收藏/最近置顶分组（从其余分组去重剔除），其余按 provider 分组保持原顺序
 * - 收藏/最近键统一为 `provider/model`（无 provider 时就是模型名）
 */
import type { ModelEndpoint } from '../client.js';
import type { TuiLang } from './i18n.js';

export interface ModelPickerEntry {
  label: string;
  value: string;
}

export interface ModelPickerOption {
  label: string;
  value: string;
  group?: boolean;
  right?: string;
}

export function modelPrefKey(value: string): string {
  return value.replace(/\u0000/g, '/');
}

function endpointFor(endpoints: ModelEndpoint[] | undefined, name: string): ModelEndpoint | undefined {
  return endpoints?.find((ep) => ep.name === name);
}

function endpointBadge(ep: ModelEndpoint | undefined): string {
  if (!ep) return '';
  if (ep.variant) return `variant:${ep.variant}`;
  if (ep.reasoningEffort) return `effort:${ep.reasoningEffort}`;
  if (ep.variants && Object.keys(ep.variants).length > 0) return 'variants';
  return '';
}

interface EnrichedEntry extends ModelPickerEntry {
  provider: string;
  key: string;
  plainName: string;
  badge: string;
}

function enrich(entries: readonly ModelPickerEntry[], endpoints: ModelEndpoint[] | undefined): EnrichedEntry[] {
  return entries.map((entry) => {
    const ep = endpointFor(endpoints, entry.value);
    const provider = ep?.provider ?? '';
    const key = provider ? `${provider}/${entry.value}` : modelPrefKey(entry.value);
    return {
      label: entry.label,
      value: provider ? `${provider}\u0000${entry.value}` : entry.value,
      provider,
      key,
      plainName: entry.value,
      badge: endpointBadge(ep),
    };
  });
}

function withFavoriteStar(label: string, favorite: boolean): string {
  return favorite ? `★ ${label}` : label;
}

function optionFor(entry: EnrichedEntry, favorite: boolean): ModelPickerOption {
  const badge = [favorite ? '★' : '', entry.badge].filter(Boolean).join(' · ');
  return {
    label: entry.label,
    value: entry.value,
    ...(badge ? { right: badge } : {}),
  };
}

/** 按 provider 分组（options 开头/切换时插组头；无 provider 时不插组头） */
function pushProviderGrouped(
  out: ModelPickerOption[],
  items: EnrichedEntry[],
  favorites: Set<string>,
  lang: TuiLang
): void {
  const hasGroups = items.some((i) => i.provider);
  if (!hasGroups) {
    for (const item of items) out.push(optionFor(item, favorites.has(item.key)));
    return;
  }
  let prev: string | null = null;
  for (const item of items) {
    if (item.provider !== prev) {
      const groupName: string = item.provider;
      out.push({ label: groupName ? `[${groupName}]` : (lang === 'en' ? 'Ungrouped' : '未分组'), value: '__group__', group: true });
      prev = groupName;
    }
    out.push(optionFor(item, favorites.has(item.key)));
  }
}

/**
 * 构建模型菜单选项（纯函数）。
 * @param entries 基础模型条目（按配置顺序）
 * @param endpoints 端点元数据（provider/effort/variant 徽标来源）
 * @param favorites 收藏键（provider/model）
 * @param recents 最近使用键（provider/model，最新在前）
 * @param query 搜索文本
 * @param lang 界面语言
 */
export function buildModelPickerOptions(
  entries: readonly ModelPickerEntry[],
  endpoints: ModelEndpoint[] | undefined,
  favorites: readonly string[],
  recents: readonly string[],
  query: string,
  lang: TuiLang = 'zh'
): ModelPickerOption[] {
  const enriched = enrich(entries, endpoints);
  const favSet = new Set(favorites);
  const queryText = query.trim().toLowerCase();

  if (queryText) {
    const tokens = queryText.split(/\s+/).filter(Boolean);
    const matches = enriched.filter((entry) => {
      const hay = `${entry.label} ${entry.key} ${entry.provider}`.toLowerCase();
      return tokens.every((t) => hay.includes(t));
    });
    // OpenCode：收藏优先（稳定排序）
    const ordered = [
      ...matches.filter((m) => favSet.has(m.key)),
      ...matches.filter((m) => !favSet.has(m.key)),
    ];
    const out: ModelPickerOption[] = [];
    pushProviderGrouped(out, ordered, favSet, lang);
    return out;
  }

  const out: ModelPickerOption[] = [];
  const byKey = new Map(enriched.map((e) => [e.key, e]));
  const favoriteEntries = [...new Set(favorites)].map((k) => byKey.get(k)).filter((e): e is EnrichedEntry => !!e);
  const favoriteKeys = new Set(favoriteEntries.map((e) => e.key));
  const recentEntries = [...new Set(recents)]
    .map((k) => byKey.get(k))
    .filter((e): e is EnrichedEntry => !!e && !favoriteKeys.has(e.key));
  const recentKeys = new Set(recentEntries.map((e) => e.key));
  if (favoriteEntries.length > 0) {
    out.push({ label: lang === 'en' ? '[Favorites]' : '[收藏]', value: '__group__', group: true });
    for (const entry of favoriteEntries) out.push(optionFor(entry, true));
  }
  if (recentEntries.length > 0) {
    out.push({ label: lang === 'en' ? '[Recent]' : '[最近]', value: '__group__', group: true });
    for (const entry of recentEntries) out.push(optionFor(entry, false));
  }
  const rest = enriched.filter((e) => !favoriteKeys.has(e.key) && !recentKeys.has(e.key));
  pushProviderGrouped(out, rest, favSet, lang);
  return out;
}

/** 记录模型使用（最近列表：最新在前、去重、上限 10） */
export function rememberRecentModel(recents: readonly string[], key: string, limit = 10): string[] {
  return [key, ...recents.filter((k) => k !== key)].slice(0, limit);
}

/** 切换收藏（已收藏移除；未收藏加到最前，与 OpenCode favoriteModels 一致） */
export function toggleFavoriteModel(favorites: readonly string[], key: string): string[] {
  return favorites.includes(key)
    ? favorites.filter((k) => k !== key)
    : [key, ...favorites.filter((k) => k !== key)];
}
