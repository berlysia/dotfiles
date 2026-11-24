import {
  normalizeHeading,
  preprocessText,
  validateBody,
  validateTitle,
  type TextRules,
} from "./entry-text.ts";
import {
  COMMON_KEY,
  isExpired,
  PROVENANCE_KEYS,
  sanitizeWhy,
  setExtra,
  untilStateOf,
  type LearningEntry,
  type LearningsFile,
} from "./learnings-file.ts";
import { retagEntry } from "./retag.ts";
import { checkUntilDate } from "./until.ts";
import {
  allowedInCommon,
  formatTriggers,
  NO_TRIGGERS,
  type ValidatedTriggers,
} from "./triggers.ts";

export const MAX_ENTRIES = 40;
const EVIDENCE_MAX = 200;
const ID_PATTERN = /^L-[0-9a-f]{12}$/;
const TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

export type LearningOp =
  | {
      op: "add";
      title: string;
      body: string;
      evidence: string;
      on?: ValidatedTriggers;
      // YYYY-MM-DD。今日以降。同じ見出しの学びがあるときは失敗する（期限を黙って捨てない）
      until?: string;
    }
  | {
      op: "update";
      id: string;
      title?: string;
      body?: string;
      evidence: string;
      // 渡せば付け替える（空なら外す）。文を変える update で渡さなければ外れる
      // （文と場面の食い違いを防ぐため。付け直すなら文と一緒に渡す）
      on?: ValidatedTriggers;
    }
  | { op: "remove"; id: string; reason: string }
  // 期限を付け替える（null は外す）。誰に許すかは呼び出し側が checkUntilChange で決める。
  // 重複した until もここで 1 つにまとまる。updated・seen・本文は変えない
  | { op: "set-until"; id: string; until: string | null }
  // 見直しの手順のコードだけが作る。モデルの応答からは作れない（llm-ops は受け付けない）。
  // 本文・on・updated・seen を変えず、checked と、渡された印だけを書く。
  // doubt / dup は undefined なら今のまま、null なら消す
  | {
      op: "review";
      id: string;
      checked: string;
      doubt?: string | null;
      dup?: string | null;
    }
  // 見直しの修正。本文だけを変え、on は今のまま、seen は増やさず、updated と checked を
  // 今の時刻にし、doubt と dup を消す。src は見直した区間（呼び出し側が作る）
  | {
      op: "review-fix";
      id: string;
      body: string;
      evidence: string;
      src: string;
    };
// 見出しか本文を作る・変える op に付ける出典。無ければ（Codex の inbox など）出典なしにする
export type OpsSource = {
  src?: string; // formatSrc の形。区間を持たない呼び出しは session id だけ
  why?: string; // 固定の why（CLI の --why）
  whyFromEvidence?: boolean; // true なら op の evidence を why にする（worker）
};
export type OpsContext = {
  today: string; // updated に書く秒までの UTC 時刻（名前は today のまま）
  source?: OpsSource | undefined;
  repoKey: string | null; // null は repo の外での `add --common`。足す項目の repos は []
  newId: () => string;
  rules: TextRules;
  extraRedact: readonly RegExp[];
  // until を付ける op の「今日」（ローカル日付）の基準。until を含む op には必須
  now?: Date;
  // ファイルに無くても拒否せず捨ててよい id（worker が LLM に見せた後に消えた項目）。
  // ここに無い存在しない id への update / remove は応答全体を拒否する
  droppableIds?: ReadonlySet<string>;
};
// 根拠と見直しの印を消して、出典を付け直す
function stampProvenance(
  entry: LearningEntry,
  source: OpsSource | undefined,
  evidence: string,
): void {
  for (const key of PROVENANCE_KEYS) setExtra(entry, key, null);
  if (source === undefined) return;
  setExtra(entry, "src", source.src ?? null);
  const why = source.whyFromEvidence === true ? evidence : source.why;
  setExtra(entry, "why", why === undefined ? null : sanitizeWhy(why));
}

export type OpsResult =
  | {
      ok: true;
      value: {
        file: LearningsFile;
        addedIds: string[];
        updatedIds: string[];
        removedIds: string[];
        evictedIds: string[];
        // 追い出した entry の本体。archive に移すために呼び出し側へ返す
        evictedEntries: LearningEntry[];
        evidence: string[];
        droppedCount: number;
      };
    }
  | { ok: false; reason: string };

// 上限を超えた分を、守る id 以外から seen の少ない順（同数なら updated の古い順、
// それも同じなら位置の早い順）に追い出す。applyOps と昇格が同じ規則を使う
export function evictEntries(
  entries: readonly LearningEntry[],
  protectedIds: ReadonlySet<string>,
  limit: number,
  now?: Date,
): {
  entries: LearningEntry[];
  evictedIds: string[];
  evictedEntries: LearningEntry[];
} {
  const excess = entries.length - limit;
  if (excess <= 0)
    return { entries: [...entries], evictedIds: [], evictedEntries: [] };
  const deadline = (entry: LearningEntry): string | null => {
    const state = untilStateOf(entry);
    return now !== undefined && state.kind === "valid" && !isExpired(entry, now)
      ? state.date
      : null;
  };
  const candidates = entries
    .map((entry, position) => ({ entry, position }))
    .filter(({ entry }) => !protectedIds.has(entry.id))
    .sort((a, b) => {
      const x = deadline(a.entry),
        y = deadline(b.entry);
      return (
        (x === null
          ? y === null
            ? 0
            : -1
          : y === null
            ? 1
            : x.localeCompare(y)) ||
        a.entry.seen - b.entry.seen ||
        a.entry.updated.localeCompare(b.entry.updated) ||
        a.position - b.position
      );
    })
    .slice(0, excess);
  const drop = new Set(candidates.map((c) => c.entry.id));
  return {
    entries: entries.filter((e) => !drop.has(e.id)),
    evictedIds: candidates.map((c) => c.entry.id),
    evictedEntries: candidates.map((c) => c.entry),
  };
}

const fail = (reason: string): OpsResult => ({ ok: false, reason });

// 全部か無しか。どれか 1 つでも不正なら何も適用しない
export function applyOps(
  file: LearningsFile,
  ops: readonly LearningOp[],
  ctx: OpsContext,
): OpsResult {
  if (file.readOnly) return fail("read-only file");

  // update と remove は同じ id 名前空間（add の見出し一致もここに衝突する）
  const removeIds = new Set<string>();
  const targetIds = new Set<string>();
  const addHeadings = new Set<string>();
  for (const op of ops) {
    if (
      op.op === "remove" ||
      op.op === "update" ||
      op.op === "review" ||
      op.op === "review-fix" ||
      op.op === "set-until"
    ) {
      if (targetIds.has(op.id)) return fail("duplicate op on the same id");
      targetIds.add(op.id);
      if (op.op === "remove") removeIds.add(op.id);
    } else {
      const heading = normalizeHeading(
        preprocessText(op.title, ctx.extraRedact),
      );
      if (addHeadings.has(heading)) return fail("duplicate heading in batch");
      addHeadings.add(heading);
    }
  }

  const next = structuredClone(file);
  const addedIds: string[] = [];
  const updatedIds: string[] = [];
  const removedIds: string[] = [];
  const evidence: string[] = [];
  const touched = new Set<string>();
  let droppedCount = 0;

  for (const op of ops) {
    if (op.op === "add") {
      const title = preprocessText(op.title, ctx.extraRedact);
      const body = preprocessText(op.body, ctx.extraRedact);
      const ev = preprocessText(op.evidence, ctx.extraRedact);
      const titleCheck = validateTitle(title, ctx.rules);
      if (!titleCheck.ok) return fail(`title: ${titleCheck.reason}`);
      const bodyCheck = validateBody(body, ctx.rules);
      if (!bodyCheck.ok) return fail(`body: ${bodyCheck.reason}`);
      if (ev.length < 1 || ev.length > EVIDENCE_MAX)
        return fail("evidence length");
      if (
        file.key === COMMON_KEY &&
        op.on !== undefined &&
        !allowedInCommon(op.on)
      )
        return fail("path-prefix is not allowed in common");

      if (op.until !== undefined) {
        if (ctx.now === undefined) return fail("until needs a clock");
        const untilCheck = checkUntilDate(op.until, ctx.now);
        if (!untilCheck.ok) return fail(`until: ${untilCheck.reason}`);
      }

      const heading = normalizeHeading(title);
      const existing = next.entries.find(
        (e) => normalizeHeading(e.title) === heading,
      );
      if (existing) {
        if (targetIds.has(existing.id))
          return fail("add and another op on the same id");
        if (op.until !== undefined)
          return fail(
            `同じ見出しの学び ${existing.id} がある。期限は agent-learnings until ${existing.id} ${op.until} で付ける`,
          );
        // この add は本文を変えないので、既存の `on` は変えず渡された `on` は捨てる
        existing.seen += 1;
        existing.updated = ctx.today;
        touched.add(existing.id);
        addedIds.push(existing.id);
        evidence.push(`add ${existing.id}: ${ev}`);
      } else {
        const taken = new Set(next.entries.map((e) => e.id));
        let id = ctx.newId();
        while (taken.has(id)) id = ctx.newId();
        const created: LearningEntry = {
          id,
          title,
          body,
          seen: 1,
          repos: ctx.repoKey === null ? [] : [ctx.repoKey],
          updated: ctx.today,
          extra:
            op.on !== undefined && op.on.length > 0
              ? [["on", formatTriggers(op.on)]]
              : [],
        };
        stampProvenance(created, ctx.source, ev);
        if (op.until !== undefined) setExtra(created, "until", op.until);
        next.entries.push(created);
        touched.add(id);
        addedIds.push(id);
        evidence.push(`add ${id}: ${ev}`);
        // 場面は学びの本体にしか残らないので、付けた値を commit の本文にも残す。
        // 見出しが既存と重なる分岐は渡された `on` を使わないので、ここにだけ足す
        if (op.on !== undefined && op.on.length > 0)
          evidence.push(`on: ${formatTriggers(op.on)}`);
        if (op.until !== undefined) evidence.push(`until: ${op.until}`);
      }
    } else if (op.op === "set-until") {
      if (!ID_PATTERN.test(op.id)) return fail("invalid id");
      const target = next.entries.find((e) => e.id === op.id);
      if (!target) return fail(`unknown id ${op.id}`);
      if (op.until !== null) {
        if (ctx.now === undefined) return fail("until needs a clock");
        const untilCheck = checkUntilDate(op.until, ctx.now);
        if (!untilCheck.ok) return fail(`until: ${untilCheck.reason}`);
      }
      setExtra(target, "until", op.until);
      evidence.push(`until ${target.id}: ${op.until ?? "removed"}`);
    } else if (op.op === "review" || op.op === "review-fix") {
      if (!ID_PATTERN.test(op.id)) return fail("invalid id");
      const target = next.entries.find((e) => e.id === op.id);
      if (!target) {
        if (ctx.droppableIds?.has(op.id)) {
          droppedCount += 1;
          continue;
        }
        return fail(`unknown id ${op.id}`);
      }
      if (op.op === "review") {
        if (!TIMESTAMP_PATTERN.test(op.checked))
          return fail("invalid checked time");
        if (typeof op.doubt === "string" && !TIMESTAMP_PATTERN.test(op.doubt))
          return fail("invalid doubt time");
        if (typeof op.dup === "string") {
          if (
            op.dup === op.id ||
            !ID_PATTERN.test(op.dup) ||
            !next.entries.some((e) => e.id === op.dup)
          )
            return fail("invalid dup partner");
        }
        setExtra(target, "checked", op.checked);
        if (op.doubt !== undefined) setExtra(target, "doubt", op.doubt);
        if (op.dup !== undefined) setExtra(target, "dup", op.dup);
        evidence.push(
          `review ${target.id}: ${op.doubt != null ? "doubt" : op.dup != null ? `dup ${op.dup}` : "checked"}`,
        );
        continue;
      }
      const ev = preprocessText(op.evidence, ctx.extraRedact);
      if (ev.length < 1 || ev.length > EVIDENCE_MAX)
        return fail("evidence length");
      const body = preprocessText(op.body, ctx.extraRedact);
      const bodyCheck = validateBody(body, ctx.rules);
      if (!bodyCheck.ok) return fail(`body: ${bodyCheck.reason}`);
      if (body === target.body) {
        // 本文が同じなら ok と同じ（根拠も出典も動かさない）
        setExtra(target, "checked", ctx.today);
        setExtra(target, "doubt", null);
        setExtra(target, "dup", null);
        evidence.push(`review ${target.id}: checked`);
        continue;
      }
      target.body = body;
      target.updated = ctx.today;
      touched.add(target.id);
      updatedIds.push(target.id);
      // 根拠と見直しの印を消して付け直す。on は触らない
      for (const key of PROVENANCE_KEYS) setExtra(target, key, null);
      setExtra(target, "src", op.src);
      setExtra(target, "why", sanitizeWhy(ev));
      setExtra(target, "checked", ctx.today);
      evidence.push(`fix ${target.id}: ${ev}`);
    } else if (op.op === "update") {
      if (!ID_PATTERN.test(op.id)) return fail("invalid id");
      const target = next.entries.find((e) => e.id === op.id);
      if (!target) {
        if (ctx.droppableIds?.has(op.id)) {
          droppedCount += 1;
          continue;
        }
        return fail(`unknown id ${op.id}`);
      }
      const ev = preprocessText(op.evidence, ctx.extraRedact);
      if (ev.length < 1 || ev.length > EVIDENCE_MAX)
        return fail("evidence length");
      if (
        file.key === COMMON_KEY &&
        op.on !== undefined &&
        !allowedInCommon(op.on)
      )
        return fail("path-prefix is not allowed in common");
      let title = target.title;
      let body = target.body;
      if (op.title !== undefined) {
        title = preprocessText(op.title, ctx.extraRedact);
        const titleCheck = validateTitle(title, ctx.rules);
        if (!titleCheck.ok) return fail(`title: ${titleCheck.reason}`);
        const heading = normalizeHeading(title);
        if (
          next.entries.some(
            (e) => e.id !== target.id && normalizeHeading(e.title) === heading,
          ) ||
          addHeadings.has(heading)
        )
          return fail("title collides with another heading");
      }
      if (op.body !== undefined) {
        body = preprocessText(op.body, ctx.extraRedact);
        const bodyCheck = validateBody(body, ctx.rules);
        if (!bodyCheck.ok) return fail(`body: ${bodyCheck.reason}`);
      }
      const textChanged = title !== target.title || body !== target.body;
      const at = next.entries.findIndex((e) => e.id === target.id);
      touched.add(target.id);
      updatedIds.push(target.id);

      if (!textChanged && op.on !== undefined) {
        // 場面だけの付け替えは seen と updated を動かさない
        const retagged = retagEntry(target, op.on, ev);
        next.entries[at] = retagged.entry;
        if (retagged.line !== null) evidence.push(retagged.line);
        continue;
      }
      target.title = title;
      target.body = body;
      target.seen += 1;
      target.updated = ctx.today;
      evidence.push(`update ${target.id}: ${ev}`);
      if (textChanged) {
        // 文を変えたら、渡されなければ `on` を外す。場面は旧い文に対して付けたものなので、
        // 書き換えた文に載せたままにすると、文と場面が食い違ったまま注入される。
        // 残したいなら文と一緒に `on` を渡す（誰が付けた場面かでは区別しない）
        const retagged =
          op.on !== undefined
            ? retagEntry(target, op.on, ev)
            : retagEntry(target, NO_TRIGGERS, "updated by worker");
        next.entries[at] = retagged.entry;
        if (retagged.line !== null) evidence.push(retagged.line);
        stampProvenance(retagged.entry, ctx.source, ev);
      }
    } else {
      if (!ID_PATTERN.test(op.id)) return fail("invalid id");
      const at = next.entries.findIndex((e) => e.id === op.id);
      if (at < 0) {
        if (ctx.droppableIds?.has(op.id)) {
          droppedCount += 1;
          continue;
        }
        return fail(`unknown id ${op.id}`);
      }
      const reason = preprocessText(op.reason, ctx.extraRedact);
      if (reason.length < 1 || reason.length > EVIDENCE_MAX)
        return fail("reason length");
      next.entries.splice(at, 1);
      removedIds.push(op.id);
      evidence.push(`remove ${op.id}: ${reason}`);
    }
  }

  const evicted = evictEntries(next.entries, touched, MAX_ENTRIES, ctx.now);
  next.entries = evicted.entries;
  const evictedIds = evicted.evictedIds;

  return {
    ok: true,
    value: {
      file: next,
      addedIds,
      updatedIds,
      removedIds,
      evictedIds,
      evictedEntries: evicted.evictedEntries,
      evidence,
      droppedCount,
    },
  };
}
