import {
  DisconnectedError,
  InputActionError,
  InputBlockedError,
  StaleElementError,
  type Tab,
} from "stealthcdp";
import { throwIfAccessProblem } from "./dom.ts";
import { PLATFORM } from "../config.ts";
import {
  entry,
  normalize,
  resource,
  UUID,
  platformHost,
  isCasePoolUrl,
  isPlaceholderEntry,
  isPlatformHome,
  discoveryBoundary,
} from "../domain/identity.ts";
import { PlatformHttp } from "../browser/http.ts";
import type { Authentication, Lease } from "../browser/auth.ts";
import type { TabScope } from "../browser/runtime.ts";
import type { Repository, Task } from "../storage/repository.ts";
import {
  AuthenticationError,
  ReviewRequired,
  failureRecovery,
  type Recovery,
  data,
  list,
  sleep,
} from "../utils.ts";
export interface Manifest {
  links: string[];
  complete: boolean;
  message?: string;
  recovery?: Recovery;
  residual?: boolean;
  /** URL activity destinations are collected, but do not define that activity's completion. */
  optionalLinks?: string[];
  /** Static content and missing pages are not learning tasks. */
  ignored?: string;
}
export interface DiscoveryContext {
  repo: Repository;
  auth: Authentication;
  lease: Lease;
  scope: TabScope;
  report: (text: string) => void;
  logError?: (error: unknown, context?: string) => void;
}

function subjectSectionCompleted(
  section: any,
  subject: Pick<Task, "businessId">,
): boolean {
  const p = section?.progress;
  return (
    !!section?.id &&
    !!p &&
    String(p.finishStatus) === "2" &&
    String(p.courseId).toLowerCase() === subject.businessId.toLowerCase() &&
    String(p.sectionId).toLowerCase() === String(section.id).toLowerCase() &&
    !!section.resourceId &&
    String(p.resourceId) === String(section.resourceId)
  );
}

export function subjectManifest(payload: unknown, subject: Task): Manifest {
  const links: string[] = [];
  const optionalLinks: string[] = [];
  const requiredIds = new Set<string>();
  const idOf = (url: string) => entry(url, "manifest").id;
  let complete = true,
    count = 0,
    residual = false;
  for (const chapter of list(payload)) {
    if (!Array.isArray(chapter?.courseChapterSections)) {
      complete = false;
      residual = true;
      continue;
    }
    for (const s of chapter.courseChapterSections) {
      count++;
      try {
        if (Number(s.sectionType) === 10) {
          const url = resource(
            "course",
            s.attachmentId || s.resourceId,
            subject.businessId,
            s.required,
          );
          links.push(url);
          requiredIds.add(idOf(url));
        } else if (Number(s.sectionType) === 9) {
          const url = resource("exam", s.resourceId);
          links.push(url);
          requiredIds.add(idOf(url));
        } else if (Number(s.sectionType) === 3) {
          residual ||= !subjectSectionCompleted(s, subject);
          const destination = new URL(s.url);
          if (
            !["http:", "https:"].includes(destination.protocol) ||
            destination.username ||
            destination.password
          )
            throw new Error("主题外链地址无效");
          // External documents are activities on the subject, not crawl roots.
          if (
            platformHost(destination.hostname) ||
            isCasePoolUrl(destination)
          ) {
            const destinations = extractLinks([destination.href], subject.url);
            optionalLinks.push(...destinations);
            links.push(...destinations);
          }
        } else {
          complete = false;
          residual = true;
        }
      } catch {
        complete = false;
        residual = true;
      }
    }
  }
  return {
    links,
    complete: complete && count > 0,
    residual: residual || !complete || count === 0,
    optionalLinks: optionalLinks.filter((url) => !requiredIds.has(idOf(url))),
    message: !complete ? "主题仍有无法识别的章节，已保留已发现课程" : undefined,
  };
}
export function extractLinks(texts: string[], base: string): string[] {
  const links = new Set<string>();
  const accept = (raw: string) => {
    try {
      raw = raw.trim().replace(/&amp;/g, "&");
      if (
        !raw ||
        raw.length > 8192 ||
        /[\s<>"'`\\{}()]/.test(raw) ||
        /%3[ce]/i.test(raw)
      )
        return;
      if (raw.startsWith("#") && !raw.startsWith("#/")) return;
      if (
        /^(?:\/#|#)?\/(?:study\/(?:course\/(?:(?:detail|preview)\/)?|subject\/(?:detail|preview)\/)|exam\/(?:exam\/)?(?:answer-paper|exam-detail)\/|train-new\/(?:class-detail(?:-preview)?|class-preview)\/)/i.test(
          raw,
        )
      )
        raw = `${PLATFORM}/#${raw.replace(/^(?:\/#|#)/, "")}`;
      const url = normalize(new URL(raw, base).href);
      if (isPlaceholderEntry(url)) return;
      const parsed = new URL(url);
      const e = entry(url, "discovery");
      if (
        e.kind !== "entry" ||
        (/\/topic\//i.test(parsed.pathname) &&
          /(?:\.html?\/?|\/)$/i.test(parsed.pathname)) ||
        isCasePoolUrl(parsed)
      )
        links.add(url);
    } catch {}
  };
  for (const input of texts) {
    const text = input.replace(/<!--[\s\S]*?-->/g, "");
    accept(text);
    const absolute = /https?:\/\/[^\s"'<>`\\{}()]+/g;
    for (const match of text.matchAll(absolute)) accept(match[0]);
    for (const match of text.matchAll(
      /(?:^|\s)(?:href|src|data-url)\s*=\s*["']([^"'<>`\s]+)["']/gi,
    ))
      accept(match[1]);
    // Read whole routes: invalid source tails must not become bare courses.
    // Remove full URLs first so their sources are validated only once.
    for (const match of text
      .replace(absolute, "")
      .matchAll(
        /(?:\/#|#)?\/(?:study\/(?:course\/(?:(?:detail|preview)\/)?|subject\/(?:detail|preview)\/)|exam\/(?:exam\/)?(?:answer-paper|exam-detail)\/|train-new\/(?:class-detail(?:-preview)?|class-preview)\/)[^\s"'<>`\\{}()]+/gi,
      ))
      accept(`${PLATFORM}/#${match[0].replace(/^(?:\/#|#)/, "")}`);
  }
  return [...links];
}
export async function traverse(
  roots: string[],
  read: (task: Task, nested: boolean) => Promise<Manifest>,
  ctx: Pick<DiscoveryContext, "repo" | "lease" | "report">,
  limits = { entries: 1000, depth: 32 },
) {
  ctx.lease.signal.throwIfAborted();
  type State = "complete" | "pending" | "failed" | "ignored";
  const visited = new Map<string, State>(),
    active = new Set<string>();
  const observed = new Map<string, { task: Task; children: string[] }>();
  let expanded = 0;
  const found: Task[] = [],
    issues: { url: string; message: string; recovery: Recovery }[] = [],
    pending: { url: string; message: string }[] = [];
  const failure = (
    task: Task,
    message: string,
    reason = "discovery_incomplete",
    recovery: Recovery = "retry",
  ) => {
    ctx.repo.remove(task.id, "failure");
    ctx.repo.review(task, reason, {
      message,
      ignored: undefined,
      discoveryComplete: false,
      ownDiscoveryComplete: false,
      recovery,
    });
    issues.push({ url: task.url, message, recovery });
    ctx.report(
      `${recovery === "blocked" ? "入口受阻" : "入口解析未完成"}：${message}（${task.url}）`,
    );
    visited.set(task.id, "failed");
  };
  const defer = (task: Task, message: string, direct = false) => {
    ctx.repo.remove(task.id, "failure");
    ctx.repo.outcome(task.id, direct ? "READY" : "WAITING_CHILDREN", {
      reason: "discovery_pending",
      ignored: undefined,
      message,
      recovery: undefined,
      discoveryComplete: false,
      ownDiscoveryComplete: !direct,
    });
    if (!direct) ctx.repo.remove(task.id, "discover");
    visited.set(task.id, "pending");
    if (direct) pending.push({ url: task.url, message });
  };
  const ignored = new Set<string>();
  const inScope = discoveryBoundary(roots);
  const explicit = new Set(roots.map(normalize));
  const related = new Set<string>();
  const usable = (url: string) => {
    if (!isPlaceholderEntry(url) && !isPlatformHome(url)) return true;
    ignored.add(url);
    return false;
  };
  async function visit(task: Task, depth: number): Promise<State> {
    ctx.lease.signal.throwIfAborted();
    if (visited.has(task.id)) return visited.get(task.id)!;
    if (active.has(task.id)) return "complete";
    // Explicitly resubmitting a failed entry is a recheck. Merely encountering
    // it through another branch must not silently reactivate a blocked task.
    if (ctx.repo.hasFailure(task.id)) {
      if (
        explicit.has(task.url) ||
        (task.kind !== "course" && task.details.recovery === "retry")
      )
        ctx.repo.retry(task);
      else if (task.kind !== "course" && task.kind !== "exam") {
        issues.push({
          url: task.url,
          message: task.details.message,
          recovery: task.details.recovery,
        });
        visited.set(task.id, "failed");
        return "failed";
      }
    }
    if (task.kind === "course" || task.kind === "exam") {
      ctx.repo.enqueue(
        task,
        task.kind === "exam"
          ? task.manualSubmit
            ? "review"
            : "exam"
          : "learn",
      );
      found.push(task);
      visited.set(task.id, "complete");
      return "complete";
    }
    ctx.repo.enqueue(task, "discover");
    if (depth > limits.depth || expanded >= limits.entries) {
      defer(task, "本轮解析额度已用完，此入口已保留待继续解析", true);
      return "pending";
    }
    expanded++;
    active.add(task.id);
    ctx.report(`正在解析入口 ${expanded}：${task.url}`);
    try {
      const manifest = await read(task, depth > 0);
      if (manifest.ignored && task.kind === "entry") {
        ctx.repo.discardEntry(task, manifest.ignored);
        ignored.add(task.url);
        visited.set(task.id, "ignored");
        return "ignored";
      }
      ctx.repo.outcome(task.id, "READY", {
        discoveryComplete: false,
        ownDiscoveryComplete: manifest.complete,
        residual: !!manifest.residual,
        ignored: undefined,
      });
      const optional = new Set((manifest.optionalLinks || []).map(normalize));
      const relatedEntries: string[] = [];
      const candidates: Task[] = [];
      const requiredById = new Map<string, boolean>();
      for (const url of new Set(manifest.links.map(normalize))) {
        if (!usable(url)) continue;
        if (!inScope(url)) {
          relatedEntries.push(url);
          ctx.repo.unlink(task.id, entry(url, ctx.lease.account).id);
          if (!related.has(url))
            ctx.report(`延伸专题未展开，可单独录入：${url}`);
          related.add(url);
          continue;
        }
        const child = ctx.repo.upsert(url, ctx.lease.account);
        const isRequired = !optional.has(url) && child.required !== "0";
        if (!requiredById.has(child.id)) candidates.push(child);
        requiredById.set(
          child.id,
          (requiredById.get(child.id) ?? false) || isRequired,
        );
      }
      ctx.repo.outcome(task.id, "READY", { relatedEntries });
      // Keep the full graph for reachability, including back edges omitted by storage.
      observed.set(task.id, {
        task,
        children: candidates.map((child) => child.id),
      });
      const children = candidates.filter(
        (child) =>
          visited.get(child.id) !== "ignored" &&
          !active.has(child.id) &&
          ctx.repo.link(
            task,
            child,
            requiredById.get(child.id) ?? true,
            manifest.complete,
          ),
      );
      // Persist all children before recursively touching another container.
      for (const child of children)
        ctx.repo.enqueue(
          child,
          child.kind === "course"
            ? "learn"
            : child.kind === "exam"
              ? child.manualSubmit
                ? "review"
                : "exam"
              : "discover",
        );
      let childrenComplete = true;
      for (const child of children.filter(
        (c) => c.kind === "course" || c.kind === "exam",
      ))
        await visit(child, depth + 1);
      for (const child of children) {
        const state = await visit(child, depth + 1);
        childrenComplete =
          (state === "complete" || state === "ignored") && childrenComplete;
      }
      if (manifest.residual) ctx.repo.enqueue(task, "learn");
      if (manifest.complete && childrenComplete) {
        ctx.repo.remove(task.id, "discover");
        ctx.repo.remove(task.id, "failure");
        if (!manifest.residual) ctx.repo.remove(task.id, "learn");
        ctx.repo.outcome(
          task.id,
          manifest.residual ? "WAITING_SYNC" : "WAITING_CHILDREN",
          {
            discoveryComplete: true,
            ownDiscoveryComplete: true,
            residual: !!manifest.residual,
            reason: undefined,
            message: undefined,
            recovery: undefined,
          },
        );
        ctx.repo.reconcile(task.id);
        visited.set(task.id, "complete");
      } else if (!manifest.complete)
        failure(
          task,
          manifest.message || "子入口尚未完整解析，已发现任务已保留",
          "discovery_incomplete",
          manifest.recovery,
        );
      else defer(task, "子入口待解析或处理，已发现课程可正常学习");
      return visited.get(task.id)!;
    } catch (e) {
      if (
        ctx.lease.signal.aborted ||
        e instanceof AuthenticationError ||
        e instanceof DisconnectedError ||
        e instanceof InputBlockedError
      )
        throw e;
      failure(
        task,
        e instanceof Error ? e.message : "入口解析失败",
        e instanceof ReviewRequired ? e.reason : "discovery_incomplete",
        failureRecovery(e),
      );
      return "failed";
    } finally {
      active.delete(task.id);
    }
  }
  const tasks = [...new Set(roots.map(normalize))]
    .filter(usable)
    .map((url) => ctx.repo.upsert(url, ctx.lease.account));
  const retireLegacy = (canonicalIds: ReadonlySet<string>) => {
    for (const row of ctx.repo.db
      .prepare(
        "SELECT DISTINCT t.id FROM tasks t JOIN queues q ON q.task_id=t.id WHERE t.account=? AND t.kind='entry'",
      )
      .all(ctx.lease.account)) {
      const legacy = ctx.repo.task(String(row.id));
      try {
        if (canonicalIds.has(entry(legacy.url, legacy.account).id))
          ctx.repo.migrateEntry(legacy);
      } catch {}
    }
  };
  retireLegacy(new Set(tasks.map((task) => task.id)));
  for (const task of tasks)
    ctx.repo.enqueue(
      task,
      task.kind === "course"
        ? "learn"
        : task.kind === "exam"
          ? task.manualSubmit
            ? "review"
            : "exam"
          : "discover",
    );
  for (const task of tasks) await visit(task, 0);
  // A successful static branch is useful only if it reaches a business resource
  // or an unresolved page. Propagate backwards so cycles cannot hide such paths.
  const parents = new Map<string, string[]>();
  for (const [id, node] of observed)
    for (const child of node.children) {
      const ids = parents.get(child) || [];
      ids.push(id);
      parents.set(child, ids);
    }
  const useful = new Set(
    [...visited]
      .filter(
        ([id, state]) =>
          state !== "ignored" &&
          (state !== "complete" || ctx.repo.task(id).kind !== "entry"),
      )
      .map(([id]) => id),
  );
  const frontier = [...useful];
  for (let i = 0; i < frontier.length; i++)
    for (const parent of parents.get(frontier[i]) || [])
      if (!useful.has(parent)) {
        useful.add(parent);
        frontier.push(parent);
      }
  for (const [id, { task }] of observed) {
    if (
      task.kind !== "entry" ||
      useful.has(id) ||
      visited.get(id) !== "complete"
    )
      continue;
    ctx.repo.discardEntry(task, "此分支未发现学习入口，已跳过");
    ignored.add(task.url);
  }
  return {
    found,
    issues,
    pending,
    ignored: ignored.size,
    related: [...related],
    expanded,
    complete: issues.length === 0 && pending.length === 0,
  };
}
export async function discover(urls: string[], ctx: DiscoveryContext) {
  let apiTab: Tab | undefined;
  let catalogTab: Tab | undefined;
  const inScope = discoveryBoundary(urls);
  const scanned = new Set<string>();
  const platform = async (task: Task) => {
    if (!apiTab || apiTab.closed)
      apiTab = await ctx.auth.navigate(ctx.scope, task.url, ctx.lease);
    return new PlatformHttp(apiTab, ctx.auth, ctx.lease);
  };
  try {
    return await traverse(
      urls,
      async (task) => {
        if (task.kind === "subject")
          return subjectManifest(
            await (
              await platform(task)
            ).json(
              `/api/v1/course-study/subject/chapter-progress?courseId=${task.businessId}&knowledgePaymentEnable=false`,
            ),
            task,
          );
        if (task.kind === "class")
          return await classManifest(await platform(task), task, ctx);
        catalogTab = await ctx.auth.navigate(
          ctx.scope,
          task.url,
          ctx.lease,
          catalogTab?.closed ? undefined : catalogTab,
        );
        const actual = entry(catalogTab.url, ctx.lease.account);
        if (isPlatformHome(actual.url))
          return {
            links: [],
            complete: true,
            ignored: "页面回到平台首页，已停止扩展",
          };
        if (!inScope(actual.url)) {
          const snapshot = await catalogTab.evaluate(
            catalogSnapshot,
            undefined,
            { timeout: 15000, signal: ctx.lease.signal },
          );
          if (catalogPageState(snapshot) === "missing")
            return {
              links: [],
              complete: true,
              ignored: "平台占位或错误页，已跳过",
            };
          return {
            links: [],
            complete: false,
            message: `入口跳转到其他专题，已停止扩展：${actual.url}`,
          };
        }
        if (actual.kind !== "entry")
          return { links: [actual.url], complete: true };
        if (scanned.has(actual.url))
          return {
            links: [],
            complete: true,
            ignored: "页面返回已解析入口，已停止回流",
          };
        if (actual.url !== task.url)
          return { links: [actual.url], complete: true };
        const result = await catalogManifest(catalogTab, ctx);
        if (result.complete) scanned.add(actual.url);
        return result;
      },
      ctx,
    );
  } finally {
    await Promise.allSettled([apiTab?.close(), catalogTab?.close()]);
  }
}
async function classManifest(
  http: PlatformHttp,
  task: Task,
  ctx: DiscoveryContext,
): Promise<Manifest> {
  const registration = "/gwapi/v1/saas-stu/web-biz/latest/train/class-student";
  const permitEndpoint = `/gwapi/v1/saas-stu/web-biz/latest/train/classInfo/permit/${task.businessId}`;
  let warmed = false;
  const readClassSafe = async <T>(
    fn: (client: PlatformHttp) => Promise<T>,
  ): Promise<T> => {
    try {
      return await fn(http);
    } catch (error) {
      if (
        warmed ||
        !(error instanceof ReviewRequired) ||
        error.reason !== "platform_rejected" ||
        !/错误码\s*60111\b/.test(error.message)
      )
        throw error;
      warmed = true;
      // The platform's `/safe/` endpoints require a server-side permit cache
      // populated by the PaaS class permit endpoint; otherwise cold requests
      // fail with 422/60111 even for eligible or already-enrolled students.
      try {
        await http.json(permitEndpoint, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: "",
        });
      } catch (permitError) {
        if (
          ctx.lease.signal.aborted ||
          permitError instanceof AuthenticationError
        )
          throw permitError;
        throw error;
      }
      return await fn(http);
    }
  };
  const progress = async () => {
    const result = await http.json(
        `${registration}/registrationProgress?classId=${task.businessId}`,
      ),
      p = data(result);
    if (
      String(result.code) !== "0" ||
      p.classInfoId?.toLowerCase() !== task.businessId ||
      !["0", "1", "2", "3", "4", "5"].includes(String(p.registerStatus))
    )
      throw new ReviewRequired("enrollment_blocked", "培训班报名状态不完整");
    return p;
  };
  let p = await progress();
  const blockedStatus = () => {
    const message = (
      {
        "1": "培训班报名待审核，审核通过后可继续解析",
        "2": "培训班报名审核未通过，请在平台处理",
        "3": "培训班报名待审核，审核通过后可继续解析",
        "4": "培训班报名待缴费，请在平台处理",
      } as Record<string, string>
    )[String(p.registerStatus)];
    if (message)
      throw new ReviewRequired("enrollment_blocked", message, "blocked");
  };
  const pending = ctx.repo.pending(task, "enroll");
  if (String(p.registerStatus) === "5") {
    for (const intent of pending)
      ctx.repo.confirm(intent.id, { registerStatus: 5 });
    ctx.report("培训班已报名，继续解析课程");
  } else {
    blockedStatus();
    // registrationProgress omits the signup dates. The class page's basic
    // endpoint provides the window and server time, even for an expired class.
    const detail = await readClassSafe((client) =>
      client.json(
        `/api/v1/training/test-student/class-info/safe/front/basic/${task.businessId}`,
      ),
    );
    const info = data(detail);
    if (
      (detail.code !== undefined && String(detail.code) !== "0") ||
      info.id?.toLowerCase() !== task.businessId ||
      !Object.hasOwn(info, "registerStartTime") ||
      !Object.hasOwn(info, "registerEndTime")
    )
      throw new ReviewRequired(
        "enrollment_blocked",
        "培训班报名期限尚未确认，请重试",
      );
    const date = (value: unknown) => {
      if (value === null || value === undefined || value === "") return;
      // This platform returns Chinese local time without an offset. Do not
      // interpret it in the timezone of whichever machine runs the workbench.
      const raw = String(value).trim();
      const local =
        /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?$/;
      const time =
        typeof value === "number"
          ? value
          : Date.parse(
              local.test(raw) ? `${raw.replace(" ", "T")}+08:00` : raw,
            );
      if (!Number.isFinite(time))
        throw new ReviewRequired(
          "enrollment_blocked",
          "培训班报名时间格式无法识别，请在平台核对",
        );
      return time;
    };
    const start = date(info.registerStartTime),
      end = date(info.registerEndTime),
      now = date(info.currentTime);
    if (now === undefined)
      throw new ReviewRequired(
        "enrollment_blocked",
        "平台当前时间尚未确认，请重试",
      );
    const format = (time: number) =>
      new Date(time + 8 * 3600000).toISOString().slice(0, 16).replace("T", " ");
    if (end !== undefined && now > end)
      throw new ReviewRequired(
        "enrollment_closed",
        `培训班报名已结束（截止 ${format(end)}，北京时间），请联系班务人员`,
        "blocked",
      );
    if (start !== undefined && now < start)
      throw new ReviewRequired(
        "enrollment_not_open",
        `培训班报名尚未开始（${format(start)}，北京时间），请在开放后重试`,
        "blocked",
      );
    if (pending.length)
      throw new ReviewRequired(
        "enrollment_blocked",
        "上次报名结果尚未确认，已重新查询状态，请在平台核实后重试",
        "blocked",
      );
    const options = p.classInfoVo;
    if (
      !options ||
      String(options.payType) !== "0" ||
      String(options.signupFile) === "1" ||
      (String(options.isRegister) === "1" &&
        String(options.isRegisterReason) === "1")
    )
      throw new ReviewRequired(
        "enrollment_blocked",
        "此培训班需要额外报名资料或付费，请在平台报名",
        "blocked",
      );
    ctx.report("培训班尚未报名，正在自动报名");
    ctx.auth.assert(ctx.lease);
    const intent = ctx.repo.intent(task, "enroll", {
      registerStatus: p.registerStatus,
    });
    const result = await http.json(`${registration}/register`, {
      method: "POST",
      body: { classId: task.businessId },
      headers: { permitenable: "false" },
    });
    if (String(result.code) !== "0")
      throw new ReviewRequired(
        "enrollment_blocked",
        "报名结果未确认，请在平台核对",
      );
    for (let n = 0; n < 5; n++) {
      if (n) await sleep(500, ctx.lease.signal);
      p = await progress();
      if (String(p.registerStatus) === "5") break;
      blockedStatus();
    }
    if (String(p.registerStatus) !== "5")
      throw new ReviewRequired(
        "enrollment_blocked",
        "报名接口已返回，但平台尚未确认报名成功，请稍后重试核验",
      );
    ctx.repo.confirm(intent, { registerStatus: 5 });
    // Role transitions from AUDIENCE to STUDENT after signup; allow one fresh
    // permit check if subsequent `/safe/` chapter reads return a cold 422/60111.
    warmed = false;
    ctx.report("培训班报名成功，开始解析课程");
  }
  const prefix = "/api/v1/training/student/class-info/safe";
  const chapters = list(
    await readClassSafe((client) =>
      client.json(`${prefix}/chapter?classId=${task.businessId}`),
    ),
  );
  if (!chapters.length)
    return { links: [], complete: false, message: "培训班章节清单为空" };
  const links: string[] = [];
  const optionalLinks: string[] = [];
  const requiredIds = new Set<string>();
  const idOf = (url: string) => entry(url, "manifest").id;
  const problems: { message: string; recovery: Recovery }[] = [];
  const decodeActivityUrl = (raw: string) => {
    const trimmed = raw.trim();
    try {
      const parsed = new URL(trimmed);
      if (
        ["http:", "https:"].includes(parsed.protocol) &&
        platformHost(parsed.hostname) &&
        !parsed.username &&
        !parsed.password
      ) {
        const decodeHash = (body: string) => {
          const q = body.indexOf("?");
          if (q < 0 && /%3f/i.test(body)) {
            try {
              return decodeURIComponent(body);
            } catch {}
          }
          const route = q < 0 ? body : body.slice(0, q);
          const query = q < 0 ? "" : body.slice(q);
          return `${route.replace(/%26/gi, "&").replace(/%2f/gi, "/").replace(/%40/gi, "@")}${query}`;
        };
        if (!parsed.hash && /^\/%23(?:%2f|\/)/i.test(parsed.pathname)) {
          parsed.hash = `#${decodeHash(parsed.pathname.slice(4))}`;
          parsed.pathname = "/";
          return parsed.href;
        }
        if (parsed.hash) {
          const body = parsed.hash.slice(1);
          const decoded = decodeHash(body);
          if (decoded !== body) {
            parsed.hash = `#${decoded}`;
            return parsed.href;
          }
        }
      }
      return trimmed;
    } catch {
      return decodeURIComponent(trimmed);
    }
  };
  for (const chapter of chapters) {
    const label = `章节「${chapter.name || chapter.id || "缺少 ID"}」`;
    if (!UUID.test(String(chapter.id))) {
      problems.push({ message: `${label}：章节 ID 无效`, recovery: "retry" });
      continue;
    }
    let page = 1;
    const seen = new Set<string>();
    const chapterItems: { key: string; page: number; item: any }[] = [];
    let expected: number | undefined;
    try {
      let ended = false;
      for (; page <= 200; page++) {
        // The standard list exposes the total; the PAAS preview/more endpoints
        // report a preview count and zero respectively, not the chapter total.
        const payload = await readClassSafe((client) =>
          client.json(
            `${prefix}/chapter-activity-list?classId=${task.businessId}&chapterId=${chapter.id}&page=${page}&pageSize=10`,
          ),
        );
        const items = list(payload);
        let added = 0;
        for (const item of items) {
          const key = String(item.id || "");
          if (!key) {
            problems.push({
              message: `${label}第 ${page} 页：活动缺少 ID`,
              recovery: "retry",
            });
            continue;
          }
          if (seen.has(key)) continue;
          seen.add(key);
          added++;
          chapterItems.push({ key, page, item });
        }
        if (
          !Number.isSafeInteger(payload.recordCount) ||
          payload.recordCount < 0
        )
          throw new Error("平台未返回有效的活动总数");
        if (expected !== undefined && expected !== payload.recordCount)
          throw new Error("分页期间活动总数发生变化，请重新解析");
        expected = payload.recordCount as number;
        if (seen.size === expected) {
          ended = true;
          break;
        }
        if (seen.size > expected)
          throw new Error(
            `已读取 ${seen.size} 个活动，超过平台声明的 ${expected} 个`,
          );
        if (!added)
          throw new Error(
            `已读取 ${seen.size}/${expected} 个活动，接口未返回新的活动`,
          );
      }
      if (!ended && page > 200)
        problems.push({
          message: `${label}：已读取 200 页，仍未确认列表结束`,
          recovery: "retry",
        });
    } catch (e) {
      if (
        ctx.lease.signal.aborted ||
        e instanceof AuthenticationError ||
        e instanceof DisconnectedError ||
        e instanceof InputBlockedError
      )
        throw e;
      problems.push({
        message: `${label}第 ${page} 页：${e instanceof Error ? e.message : String(e)}`,
        recovery: failureRecovery(e),
      });
    }
    // External URL activities (businessType 11) omit businessValue on the
    // standard chapter-activity-list endpoint; fetch the PAAS list on demand.
    const missingExternal = new Set(
      chapterItems
        .filter(
          ({ item }) =>
            String(item.businessType) === "11" &&
            !(
              typeof item.businessValue === "string" &&
              item.businessValue.trim()
            ),
        )
        .map(({ key }) => key),
    );
    const paasValues = new Map<string, string>();
    let paasError: unknown;
    if (missingExternal.size) {
      try {
        const paasSeen = new Set<string>();
        for (
          let paasPage = 1;
          paasPage <= 200 && paasValues.size < missingExternal.size;
          paasPage++
        ) {
          const endpoint =
            paasPage === 1
              ? `${prefix}/chapter-activity-list/paas?classId=${task.businessId}&chapterId=${chapter.id}&page=1&pageSize=5`
              : `${prefix}/chapter-activity-list/paas/more?classId=${task.businessId}&chapterId=${chapter.id}&page=${paasPage}&pageSize=5`;
          const items = list(
            await readClassSafe((client) => client.json(endpoint)),
          );
          let added = 0;
          for (const item of items) {
            const key = String(item?.id || "");
            if (!key || paasSeen.has(key)) continue;
            paasSeen.add(key);
            added++;
            if (
              missingExternal.has(key) &&
              typeof item.businessValue === "string" &&
              item.businessValue.trim()
            )
              paasValues.set(key, item.businessValue);
          }
          if (!added || (expected !== undefined && paasSeen.size >= expected))
            break;
        }
      } catch (e) {
        if (
          ctx.lease.signal.aborted ||
          e instanceof AuthenticationError ||
          e instanceof DisconnectedError ||
          e instanceof InputBlockedError
        )
          throw e;
        paasError = e;
      }
    }
    for (const { key, page: itemPage, item } of chapterItems) {
      try {
        if (String(item.businessType) === "11") {
          const raw =
            (typeof item.businessValue === "string" &&
              item.businessValue.trim()) ||
            paasValues.get(key) ||
            "";
          if (!raw) {
            if (paasError) throw paasError;
            throw new ReviewRequired(
              "class_activity_manual",
              "外链活动缺少跳转地址，需要在平台处理",
              "blocked",
            );
          }
          const destination = new URL(decodeActivityUrl(raw));
          if (
            !["http:", "https:"].includes(destination.protocol) ||
            destination.username ||
            destination.password
          )
            throw new Error("培训班外链地址无效");
          if (
            platformHost(destination.hostname) ||
            isCasePoolUrl(destination)
          ) {
            const destinations = extractLinks([destination.href], task.url);
            optionalLinks.push(...destinations);
            links.push(...destinations);
          }
          const completed =
            String(item.classStudentActivityProgress?.finishStatus) === "1";
          if (String(item.required) !== "0" && !completed)
            throw new ReviewRequired(
              "class_activity_manual",
              "必修外链活动尚未在平台确认完成，请在平台打开",
              "blocked",
            );
        } else if (item.businessValue) {
          const value = normalize(
            decodeActivityUrl(String(item.businessValue)),
          );
          links.push(value);
          if (String(item.required) === "0") optionalLinks.push(value);
          else requiredIds.add(idOf(value));
        } else if (String(item.businessType) === "8") {
          const url = normalize(
            `${resource("course", item.businessId)}/5/${item.required}/${task.businessId}`,
          );
          links.push(url);
          if (String(item.required) !== "0") requiredIds.add(idOf(url));
        } else if (["1", "7", "9"].includes(String(item.businessType))) {
          const url = resource("exam", item.businessId);
          links.push(url);
          if (String(item.required) === "0") optionalLinks.push(url);
          else requiredIds.add(idOf(url));
        } else
          throw new ReviewRequired(
            "class_activity_manual",
            `活动类型 ${item.businessType} 需要在平台处理`,
            "blocked",
          );
      } catch (error) {
        problems.push({
          message: `${label}第 ${itemPage} 页，活动 ${item.id || key}：${error instanceof Error ? error.message : String(error)}`,
          recovery: failureRecovery(error),
        });
      }
    }
  }
  return {
    links,
    optionalLinks: optionalLinks.filter((url) => !requiredIds.has(idOf(url))),
    complete: problems.length === 0,
    message: problems.length
      ? `培训班活动解析未完成：${problems.map((problem) => problem.message).join("；")}`
      : undefined,
    recovery: problems.length
      ? problems.some((problem) => problem.recovery === "retry")
        ? "retry"
        : "blocked"
      : undefined,
  };
}
export interface CatalogSnapshot {
  url: string;
  title: string;
  text: string;
  ready: boolean;
  values: string[];
  status: number;
  article: boolean;
  busy: boolean;
  interactive: boolean;
  challenge?: boolean;
  notices?: string[];
}
/** Read document semantics; no URL, directory name or site-specific class rules. */
export function catalogSnapshot(): CatalogSnapshot {
  const text = document.body?.innerText.trim() || "";
  const visible = (e: Element) =>
    e.getBoundingClientRect().height > 0 &&
    getComputedStyle(e).visibility !== "hidden";
  const headings = [...document.querySelectorAll("h1,h2")].filter(visible);
  const title = document.title.trim();
  const titleHeading =
    !!title && headings.some((e) => e.textContent?.trim() === title);
  const linkText = [...document.querySelectorAll("a")]
    .filter(visible)
    .reduce((length, e) => length + (e.textContent?.trim().length || 0), 0);
  const prose = text.length >= 100 && text.length > linkText * 3;
  const article =
    prose &&
    (titleHeading ||
      !!document.querySelector(
        'article,[itemtype="https://schema.org/Article"],[itemtype="http://schema.org/Article"],meta[property="og:type"][content="article"]',
      ));
  const navigation = performance.getEntriesByType("navigation")[0] as
    PerformanceNavigationTiming | undefined;
  const challenge = [
    ...document.querySelectorAll(
      '#captcha,.captcha-container,.geetest_panel,.geetest_panel_box,.yidun_popup,.nc-container,[data-captcha],input[name*="captcha" i],input[id*="captcha" i],iframe[src*="captcha" i]',
    ),
  ].some(visible);
  const notices = [
    ...document.querySelectorAll(
      '[role="alert"],[role="dialog"],.ant-modal-content,.el-dialog,.ant-message-notice-content,.el-message,.error-page,.access-denied,.ant-result,.el-result,h1,h2',
    ),
  ]
    .filter(visible)
    .map((e) => (e as HTMLElement).innerText.slice(0, 2000));
  return {
    url: location.href,
    title,
    text,
    ready: document.readyState !== "loading",
    values: [document.documentElement.outerHTML],
    status: navigation?.responseStatus || 0,
    article,
    busy: [
      ...document.querySelectorAll('[aria-busy="true"],[role="progressbar"]'),
    ].some(visible),
    interactive: [
      ...document.querySelectorAll(
        'button,input,select,[onclick],[data-url],[role="button"]',
      ),
    ].some(visible),
    challenge,
    notices,
  };
}
export function catalogPageState(snapshot: CatalogSnapshot) {
  const text = snapshot.text.replace(/\s+/g, " ").trim();
  if ([404, 410].includes(snapshot.status)) return "missing";
  if (snapshot.status >= 400 || snapshot.busy) return "unknown";
  if (
    /^(?:sorry\s*[,，:]?\s*)?(?:(?:404|410)\s*[:：-]?\s*)?(?:file|page|resource) not found[.!。]?$/i.test(
      text,
    ) ||
    /^(?:暂无内容[，,\s]*)?敬请期待[.…。\s]*$/.test(text)
  )
    return "missing";
  if (
    snapshot.ready &&
    snapshot.article &&
    !snapshot.interactive &&
    !/加载中|正在加载|请稍候|验证|登录|访问失败|服务异常/.test(text)
  )
    return "article";
  return "unknown";
}
const EXPAND_SELECTOR = {
  xpath:
    ".//*[(self::a or self::button or self::span or self::div or self::li) and (translate(normalize-space(.), ' ', '')='查看更多' or translate(normalize-space(.), ' ', '')='加载更多' or translate(normalize-space(.), ' ', '')='更多' or translate(normalize-space(.), ' ', '')='展开更多' or translate(normalize-space(.), ' ', '')='显示更多')]",
};
async function expandCatalog(tab: Tab, ctx: DiscoveryContext) {
  for (const element of await tab.queryAll(EXPAND_SELECTOR, {
    visible: true,
    timeout: 5000,
    signal: ctx.lease.signal,
  })) {
    let candidate;
    try {
      candidate = await element.evaluate(
        (e) => {
          const text = (e.innerText || e.textContent || "").replace(/\s/g, "");
          const link = e.closest("a[href],[onclick],[data-url]");
          const style = getComputedStyle(e);
          const interactive = (el: Element) =>
            el.matches('a,button,[role="button"]');
          const isDisabled = (el: Element) =>
            el.matches(':disabled,[aria-disabled="true"]');
          const visible = (el: Element) => {
            const rect = el.getBoundingClientRect();
            const cs = getComputedStyle(el);
            return (
              rect.width > 0 &&
              rect.height > 0 &&
              cs.visibility !== "hidden" &&
              cs.display !== "none"
            );
          };
          const nested = [...e.querySelectorAll("a,button,span,div,li")].some(
            (child) =>
              visible(child) &&
              (interactive(child) ||
                isDisabled(child) ||
                (!interactive(e) &&
                  getComputedStyle(child).pointerEvents !== "none")) &&
              (
                (child as HTMLElement).innerText ||
                child.textContent ||
                ""
              ).replace(/\s/g, "") === text,
          );
          return {
            text,
            nested,
            disabled:
              style.pointerEvents === "none" ||
              e.matches(":disabled") ||
              !!e.closest(':disabled,[aria-disabled="true"]'),
            href: link?.getAttribute("href") || "",
            values: ["href", "onclick", "data-url"].map(
              (a) => link?.getAttribute(a) || "",
            ),
          };
        },
        undefined,
        { timeout: 3000, signal: ctx.lease.signal },
      );
    } catch (e) {
      if (e instanceof StaleElementError) continue;
      throw e;
    }
    if (
      candidate.nested ||
      !["查看更多", "加载更多", "更多", "展开更多", "显示更多"].includes(
        candidate.text,
      ) ||
      candidate.disabled
    )
      continue;
    // A "more" navigation (including its child span) is already in the manifest.
    // Click only controls that expand this document, never links that open a page.
    if (
      (candidate.href &&
        candidate.href !== "#" &&
        !/^javascript:/i.test(candidate.href)) ||
      extractLinks(candidate.values, tab.url).length
    )
      continue;
    await element.click({
      signal: ctx.lease.signal,
      timeout: 5000,
      guard: () => ctx.auth.assert(ctx.lease),
    });
    return true;
  }
  return false;
}
export async function catalogManifest(
  tab: Tab,
  ctx: DiscoveryContext,
): Promise<Manifest> {
  const found = new Set<string>();
  let complete = false;
  if (isCasePoolUrl(tab.url)) return casePoolManifest(tab, ctx);
  let previous = "",
    emptySignature = "",
    emptyStable = 0,
    message: string | undefined;
  for (let round = 0; round < 21; round++) {
    ctx.auth.assert(ctx.lease);
    try {
      const snapshot = await tab.evaluate(catalogSnapshot, undefined, {
        timeout: 15000,
        signal: ctx.lease.signal,
      });
      ctx.auth.assert(ctx.lease);
      throwIfAccessProblem({
        title: snapshot.title,
        challenge: snapshot.challenge,
        notices: snapshot.notices,
      });
      const links = extractLinks(snapshot.values, snapshot.url);
      const pageState = catalogPageState(snapshot);
      const text = snapshot.text.replace(/\s+/g, " ").trim();
      const contentSignature = JSON.stringify([snapshot.title, text]);
      emptyStable = contentSignature === emptySignature ? emptyStable + 1 : 0;
      emptySignature = contentSignature;
      if (!found.size && !links.length && pageState === "missing")
        return {
          links: [],
          complete: true,
          ignored: "平台占位或错误页，已跳过",
        };
      for (const url of links) {
        found.add(url);
      }
      if (snapshot.status >= 400) {
        message = `页面请求未成功（HTTP ${snapshot.status}），请稍后重试`;
        break;
      }
      const clicked = await expandCatalog(tab, ctx);
      if (!clicked) {
        if (snapshot.busy) {
          if (round < 10) {
            await sleep(500, ctx.lease.signal);
            continue;
          }
          message = "页面仍在加载，已发现任务已保留，请稍后重试";
          break;
        }
        if (!found.size && round < 10) {
          await sleep(500, ctx.lease.signal);
          continue;
        }
        if (!found.size && emptyStable >= 3 && pageState === "article")
          return {
            links: [],
            complete: true,
            ignored: "内容介绍页未发现学习入口，已跳过",
          };
        complete = found.size > 0;
        break;
      }
      const signature = [...found].join("\n");
      if (round > 1 && signature === previous) break;
      previous = signature;
      await sleep(1200, ctx.lease.signal);
    } catch (e) {
      if (e instanceof InputActionError) await e.cleanup;
      if (
        ctx.lease.signal.aborted ||
        e instanceof AuthenticationError ||
        e instanceof DisconnectedError ||
        e instanceof InputBlockedError ||
        (e instanceof ReviewRequired && e.recovery === "blocked")
      )
        throw e;
      // An expansion failure must not erase links collected before the click.
      message = "页面展开未完成，已发现任务已保留，请重新解析此入口";
      break;
    }
  }
  return {
    links: [...found],
    complete,
    message: complete
      ? undefined
      : message || "入口尚有未确认内容，已发现任务已保留",
  };
}
async function casePoolManifest(
  tab: Tab,
  ctx: DiscoveryContext,
): Promise<Manifest> {
  ctx.auth.assert(ctx.lease);
  if (!isCasePoolUrl(tab.url)) throw new Error("案例库页面已变化，请重新解析");
  const values: string[] = [],
    seenTags = new Set<string>();
  const signal = AbortSignal.any([
    ctx.lease.signal,
    AbortSignal.timeout(90000),
  ]);
  const token = await tab.evaluate(
    () => {
      if (
        location.origin !== "https://www.ctexpert.cn" ||
        location.pathname.replace(/\/$/, "") !== "/expert-assist-web/casePool"
      )
        throw new Error("案例库页面已变化，请重新解析");
      return localStorage.getItem("userID");
    },
    undefined,
    { signal, timeout: 5000, world: "isolated" },
  );
  let complete = false;
  const request = async (path: string, body: unknown) => {
    ctx.auth.assert(ctx.lease);
    if (!token) throw new Error("案例库未登录");
    const r = await tab.fetch<any>(
      new URL(path, "https://www.ctexpert.cn").href,
      {
        method: "POST",
        redirect: "error",
        mode: "same-origin",
        responseType: "json",
        timeout: 90000,
        signal,
        headers: { "Content-Type": "application/json", token },
        body: JSON.stringify(body),
      },
    );
    ctx.auth.assert(ctx.lease);
    if (!r.ok) throw new Error("请求失败");
    const j = r.body;
    if (Number(j.code) !== 200) throw new Error("请求被拒绝");
    return j.data;
  };
  try {
    const roots = await request(
      "/expert-assist-case/tag/listTree?source=home",
      { source: "home" },
    );
    const root = roots.find((r: any) => r.name === "案例资源");
    if (!root || !Array.isArray(root.childrenList))
      throw new Error("分类不完整");
    const tags: any[] = [];
    const visit = (n: any, depth = 0) => {
      if (depth > 12) throw new Error("分类层级过深");
      if (n?.id == null || seenTags.has(String(n.id))) return;
      seenTags.add(String(n.id));
      tags.push(n.id);
      for (const c of n.childrenList || []) visit(c, depth + 1);
    };
    for (const c of root.childrenList) visit(c);
    if (!tags.length) throw new Error("分类为空");
    for (const tag of tags) {
      const seen = new Set<string>();
      let ended = false;
      for (let pageNum = 1; pageNum <= 200; pageNum++) {
        const d = await request("/expert-assist-case/case/getCaseHomeList", {
          classifyTagId: tag,
          sortFiled: "",
          sortType: "",
          pageSize: 100,
          pageNum,
        });
        if (!Array.isArray(d?.records)) throw new Error("列表缺失");
        let added = 0;
        for (const r of d.records) {
          const key = String(r.id ?? r.caseId ?? r.url ?? "");
          if (!key) throw new Error("标识缺失");
          if (!seen.has(key)) {
            seen.add(key);
            added++;
          }
          if (typeof r.url === "string") values.push(r.url);
        }
        const total =
          d.total === null || d.total === undefined || d.total === ""
            ? null
            : typeof d.total === "boolean"
              ? NaN
              : Number(d.total);
        if (total !== null && (!Number.isSafeInteger(total) || total < 0))
          throw new Error("分页总数无效");
        if (
          (total !== null && seen.size >= total) ||
          (total === null && !d.records.length)
        ) {
          ended = true;
          break;
        }
        if (!added) throw new Error("分页停滞");
      }
      if (!ended) throw new Error("分页上限");
    }
    complete = true;
  } catch (e) {
    if (
      ctx.lease.signal.aborted ||
      e instanceof AuthenticationError ||
      e instanceof DisconnectedError ||
      e instanceof InputBlockedError
    )
      throw e;
    ctx.auth.assert(ctx.lease);
  }
  ctx.auth.assert(ctx.lease);
  return {
    links: extractLinks(values, tab.url),
    complete,
    message: complete ? undefined : "案例库登录或分页未完整确认",
  };
}
