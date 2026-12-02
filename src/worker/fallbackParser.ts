import { OpenRouter } from '@openrouter/sdk';
import type { CutFlowerRawItem, FallbackStatus } from '../shared/types.ts';
import type { AiEnvConfig } from './ai.ts';
import {
  buildCanonicalRawKey,
  extractCutFlowersByLineBounds,
  extractStoreLimitTags,
  normalizeFallbackJa,
  toFullWidthKatakana,
  type LineBoundsSelection,
  type ParsedBlogPost,
} from './parser.ts';

export interface WorkersAiBinding {
  run: (model: string, input: Record<string, unknown>) => Promise<unknown>;
}

export interface SendEmailBinding {
  send: (message: {
    from: string | { email: string; name: string };
    to: string | { email: string; name: string };
    subject: string;
    text?: string;
    html?: string;
  }) => Promise<unknown>;
}

export const CLEF_DECISION_MODEL = '@cf/cloudflare/clef';
export const WORKERS_AI_FALLBACK_MODEL = '@cf/openai/gpt-oss-120b';

export interface ClefJudgeResult {
  passed: boolean;
  issueType: string;
  parseCompleteProb: number;
  pottedCleanProb: number;
  reason: string;
}

interface ClefRawResponse {
  answers?: {
    parse_complete?: { noul?: number };
    potted_clean?: { noul?: number };
    issue_type?: {
      choice?: string;
      probabilities?: Record<string, number>;
    };
  };
}

/**
 * Uses Cloudflare's native 27B Clef decision model (free tier, 0 output token cost)
 * to judge whether our deterministic rule parser cleanly extracted all cut flowers.
 */
export async function judgeParsedCutFlowersWithClef(
  ai: WorkersAiBinding,
  post: ParsedBlogPost,
): Promise<ClefJudgeResult> {
  const firstItems = post.rawItems.slice(0, 6).map((i) => i.fallbackCleanedJa);
  const lastItems = post.rawItems.slice(-6).map((i) => i.fallbackCleanedJa);
  const totalLots = post.rawItems.reduce((sum, i) => sum + i.lotCount, 0);

  const state = [
    `BLOG TITLE: ${post.title}`,
    `BLOG RAW EXCERPT (first part):\n${post.plainText.slice(0, 2600)}`,
    post.plainText.length > 2600
      ? `BLOG RAW TAIL (last part):\n${post.plainText.slice(-1200)}`
      : '',
    `RULE PARSER SUMMARY:`,
    `- Extracted unique cut flowers: ${post.rawItems.length} (from ${totalLots} rows)`,
    `- First items: ${firstItems.join(', ') || '(none)'}`,
    `- Last items: ${lastItems.join(', ') || '(none)'}`,
  ]
    .filter(Boolean)
    .join('\n\n');

  const response = (await ai.run(CLEF_DECISION_MODEL, {
    model: 'clef',
    state,
    questions: {
      parse_complete: {
        type: 'noul',
        instructions:
          'Did the rule parser extract almost all cut flowers from the cut-flower section without missing rows or truncating early?',
      },
      potted_clean: {
        type: 'noul',
        instructions:
          'Are the extracted items strictly cut flowers with NO potted plants (鉢花/鉢物/花苗/苗/寸/ポット) or section headers leaked into the list?',
      },
      issue_type: {
        type: 'choice',
        instructions: 'Which best describes the rule parser output?',
        criteria: {
          clean: 'Cut flowers accurately extracted, no potted plants or headers leaked, no wrong columns',
          truncated: 'Cut flowers were cut off early or a large portion of cut flowers is missing',
          potted_leaked: 'Potted plants (鉢花/鉢物/花苗/苗/寸) or potted section headers leaked into the extracted cut-flower list',
          wrong_column: 'Sizes, grades, or non-flower text were extracted instead of flower names',
        },
      },
    },
  })) as ClefRawResponse;

  const parseCompleteProb = Number(response?.answers?.parse_complete?.noul ?? 1);
  const pottedCleanProb = Number(response?.answers?.potted_clean?.noul ?? 1);
  const issueType = response?.answers?.issue_type?.choice || 'clean';

  const passed =
    issueType === 'clean' && parseCompleteProb >= 0.45 && pottedCleanProb >= 0.45;

  const reason = passed
    ? 'Clef 决策模型校验通过'
    : `Clef 决策模型判定解析异常（issue=${issueType}, complete=${parseCompleteProb.toFixed(2)}, pottedClean=${pottedCleanProb.toFixed(2)}）`;

  return {
    passed,
    issueType,
    parseCompleteProb,
    pottedCleanProb,
    reason,
  };
}

const LINE_BOUNDS_SYSTEM_PROMPT = `You locate the exact line range of CUT FLOWERS (切花 / 切り花) in a numbered Japanese flower market arrival post.
Rules:
- Identify the inclusive 1-based startLine and endLine covering ONLY cut flower item rows (exclude boilerplate intro, table headers, potted plants 鉢花/鉢物/花苗/苗/寸/ポット, and floral supplies 装飾用資材/資材).
- Put any non-cut-flower line numbers inside [startLine, endLine] into excludeLines (usually []).
- Classify the row format:
  - "group_variety": 2+ columns where col1 is species/group and col2 is cultivar/variety (e.g. 品名\\t品種)
  - "name_size": col1 is flower/variety name and col2 is size/grade (e.g. 品種\\t大きさ like 50CM/秀)
  - "freeform": NOT a tabular row-per-item format (e.g. numbered sentences or prose paragraphs)
- Return ONLY a single strict JSON object with no markdown fences and no explanation:
{"startLine": 9, "endLine": 107, "excludeLines": [], "format": "group_variety"}`;

const EXTRACTION_SYSTEM_PROMPT = `You extract ONLY cut flowers (切花 / 切り花) from a Japanese flower market arrival post.
Rules:
- Exclude ALL potted plants (鉢花, 鉢物, 花苗, 苗, ポット, items measured in 寸), potted orchids, section headers, and floral supplies (装飾用資材, 資材).
- Copy the original Japanese flower/variety names VERBATIM without altering katakana spelling and without translating.
- Replace any raw double quotes inside flower names with Japanese brackets 「」 so JSON stays valid.
- Deduplicate identical cut-flower varieties and count how many times each appeared in lotCount.
- Collect size/grade strings (like "50CM", "2L", "L", "秀", "60") in sizes[].
- Return ONLY a strict JSON array with no markdown fences and no explanation:
[{"name": "...", "sizes": ["..."], "lotCount": 1}]`;

interface ExtractedFlowerRow {
  name?: unknown;
  sizes?: unknown;
  lotCount?: unknown;
}

function stripFencesAndThink(rawText: string): string {
  return rawText
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
}

function parseLineBoundsJson(
  rawText: string,
): { bounds: LineBoundsSelection; isFreeform: boolean } | null {
  const cleaned = stripFencesAndThink(rawText);
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) {
    return null;
  }

  const obj = JSON.parse(cleaned.slice(start, end + 1)) as Record<string, unknown>;
  const format = typeof obj.format === 'string' ? obj.format.trim() : '';
  if (format === 'freeform') {
    return {
      isFreeform: true,
      bounds: { startLine: 0, endLine: 0, excludeLines: [], formatMode: 'name_size' },
    };
  }

  const startLine = Number(obj.startLine);
  const endLine = Number(obj.endLine);
  if (
    !Number.isFinite(startLine) ||
    !Number.isFinite(endLine) ||
    startLine < 1 ||
    endLine < startLine
  ) {
    return null;
  }

  const excludeLines = Array.isArray(obj.excludeLines)
    ? obj.excludeLines.map((n) => Number(n)).filter((n) => Number.isFinite(n) && n >= 1)
    : [];

  return {
    isFreeform: false,
    bounds: {
      startLine,
      endLine,
      excludeLines,
      formatMode: format === 'group_variety' ? 'group_variety' : 'name_size',
    },
  };
}

function parseExtractedArray(rawText: string): CutFlowerRawItem[] {
  const cleaned = stripFencesAndThink(rawText);
  const start = cleaned.indexOf('[');
  const end = cleaned.lastIndexOf(']');
  if (start === -1 || end === -1 || end <= start) {
    throw new Error('Fallback AI did not return a JSON array');
  }

  const parsed = JSON.parse(cleaned.slice(start, end + 1)) as unknown;
  if (!Array.isArray(parsed)) {
    throw new Error('Fallback AI JSON is not an array');
  }

  const itemMap = new Map<string, CutFlowerRawItem>();
  for (const row of parsed as ExtractedFlowerRow[]) {
    if (!row || typeof row !== 'object') continue;
    const rawInput = typeof row.name === 'string' ? row.name.trim() : '';
    if (!rawInput) continue;

    const { cleanedText: rawName, stores: limitedStores } =
      extractStoreLimitTags(rawInput);
    if (!rawName) continue;

    const rawKey = buildCanonicalRawKey(rawName);
    if (!rawKey) continue;

    const sizes = Array.isArray(row.sizes)
      ? row.sizes
          .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
          .map((s) => toFullWidthKatakana(s).trim())
      : [];
    const lotCount =
      typeof row.lotCount === 'number' && Number.isFinite(row.lotCount) && row.lotCount >= 1
        ? Math.round(row.lotCount)
        : 1;

    const existing = itemMap.get(rawKey);
    if (existing) {
      existing.lotCount += lotCount;
      for (const sz of sizes) {
        if (!existing.sizes.includes(sz)) existing.sizes.push(sz);
      }
      if (limitedStores.length > 0) {
        if (!existing.limitedStores) existing.limitedStores = [];
        for (const store of limitedStores) {
          if (!existing.limitedStores.includes(store)) {
            existing.limitedStores.push(store);
          }
        }
      }
    } else {
      itemMap.set(rawKey, {
        rawKey,
        rawDisplay: rawName,
        fallbackCleanedJa: normalizeFallbackJa(rawName),
        sizes,
        limitedStores,
        lotCount,
      });
    }
  }

  return Array.from(itemMap.values());
}

function extractWorkersAiText(response: unknown): string {
  if (typeof response === 'string') return response;
  if (response && typeof response === 'object') {
    const obj = response as Record<string, unknown>;
    if (typeof obj.response === 'string') return obj.response;
    // OpenAI Responses API shape (used by @cf/openai/gpt-oss-120b)
    if (Array.isArray(obj.output)) {
      let text = '';
      for (const item of obj.output as Array<{
        type?: string;
        content?: Array<{ type?: string; text?: string }>;
      }>) {
        if (item?.type === 'message' && Array.isArray(item.content)) {
          for (const part of item.content) {
            if (part?.type === 'output_text' && typeof part.text === 'string') {
              text += part.text;
            }
          }
        }
      }
      if (text) return text;
    }
    if (Array.isArray(obj.choices)) {
      const first = obj.choices[0] as { message?: { content?: string } } | undefined;
      if (typeof first?.message?.content === 'string') {
        return first.message.content;
      }
    }
  }
  return JSON.stringify(response);
}

function buildNumberedLines(plainText: string): string {
  return plainText
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .map((l, idx) => `${idx + 1}: ${l}`)
    .join('\n');
}

/**
 * Primary fallback (Stage A): Uses Cloudflare Workers AI free-tier @cf/openai/gpt-oss-120b
 * ONLY to locate cut-flower line bounds (~60-byte integer JSON), then extracts exact text
 * deterministically so katakana spelling is 100% preserved and rawKeys match D1 dictionary.
 * Falls back to freeform extraction only if the post completely stopped using tabular rows.
 */
export async function extractCutFlowersWithWorkersAi(
  ai: WorkersAiBinding,
  title: string,
  plainText: string,
): Promise<{ items: CutFlowerRawItem[]; strategy: 'line_bounds' | 'freeform' }> {
  const numbered = buildNumberedLines(plainText).slice(0, 14000);
  let lastError: unknown = null;

  // Stage A: Line-boundary detection (up to 2 attempts; tiny JSON, zero typos)
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const response = await ai.run(WORKERS_AI_FALLBACK_MODEL, {
        instructions: LINE_BOUNDS_SYSTEM_PROMPT,
        input: `Post title: ${title}\n\nNumbered lines:\n${numbered}`,
        reasoning: { effort: 'low' },
      });
      const text = extractWorkersAiText(response);
      const parsed = parseLineBoundsJson(text);
      if (parsed && !parsed.isFreeform) {
        const items = extractCutFlowersByLineBounds(plainText, parsed.bounds);
        if (items.length > 0) {
          return { items, strategy: 'line_bounds' };
        }
      }
      if (parsed?.isFreeform) {
        break;
      }
    } catch (err) {
      lastError = err;
    }
  }

  // Stage B: Freeform extraction (sanitize bare quotes first to prevent JSON breakage)
  const quoteSafeBody = plainText
    .replace(/["“”]/g, '「')
    .slice(0, 14000);
  try {
    const response = await ai.run(WORKERS_AI_FALLBACK_MODEL, {
      instructions: EXTRACTION_SYSTEM_PROMPT,
      input: `Post title: ${title}\n\nPost body:\n${quoteSafeBody}`,
      reasoning: { effort: 'low' },
    });
    const text = extractWorkersAiText(response);
    return { items: parseExtractedArray(text), strategy: 'freeform' };
  } catch (err) {
    throw lastError instanceof Error
      ? new Error(`${lastError.message} | freeform: ${err instanceof Error ? err.message : String(err)}`)
      : err;
  }
}

/**
 * Secondary fallback using OpenRouter (deepseek/deepseek-v4.1-flash-1017).
 * First attempts line-bounds mode for zero-typo precision; if freeform, extracts directly.
 */
export async function extractCutFlowersWithOpenRouterFallback(
  env: AiEnvConfig,
  title: string,
  plainText: string,
): Promise<CutFlowerRawItem[]> {
  const apiKey = env.OPENROUTER_API_KEY?.trim();
  if (!apiKey) {
    throw new Error('No OpenRouter API key configured for fallback extraction');
  }
  const model = env.OPENROUTER_MODEL?.trim() || 'deepseek/deepseek-v4.1-flash-1017';
  const client = new OpenRouter({
    apiKey,
    httpReferer: 'https://bigflower.dawnlight-flora.com',
    appTitle: 'Big Flower Today',
  });

  const runPrompt = async (instructions: string, input: string): Promise<string> => {
    const response = await client.responses.send({
      responsesRequest: { model, instructions, input },
    });
    if (!('output' in response)) {
      throw new Error('OpenRouter returned unexpected streaming response');
    }
    if (response.status !== 'completed') {
      throw new Error(
        response.error?.message ?? `OpenRouter fallback ended as ${response.status}`,
      );
    }
    let text = '';
    for (const item of response.output) {
      if (item.type === 'message') {
        for (const part of item.content) {
          if (part.type === 'output_text' && part.text) {
            text += part.text;
          }
        }
      }
    }
    return text;
  };

  // Try zero-typo line-bounds first
  try {
    const numbered = buildNumberedLines(plainText).slice(0, 14000);
    const boundsText = await runPrompt(
      LINE_BOUNDS_SYSTEM_PROMPT,
      `Post title: ${title}\n\nNumbered lines:\n${numbered}`,
    );
    const parsed = parseLineBoundsJson(boundsText);
    if (parsed && !parsed.isFreeform) {
      const items = extractCutFlowersByLineBounds(plainText, parsed.bounds);
      if (items.length > 0) return items;
    }
  } catch {
    // Fall through to freeform extraction
  }

  // Freeform extraction with quote-safe input
  const quoteSafeBody = plainText.replace(/["“”]/g, '「').slice(0, 14000);
  const text = await runPrompt(
    EXTRACTION_SYSTEM_PROMPT,
    `Post title: ${title}\n\nPost body:\n${quoteSafeBody}`,
  );
  return parseExtractedArray(text);
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Strips upstream URLs and store names before writing into public GitHub Issues.
 */
export function sanitizeTextForPublicIssue(text: string): string {
  return text
    .replace(/https?:\/\/[^\s)>'"]+/gi, '[redacted-url]')
    .replace(/bigflower(?:sugi)?(?:\.co\.jp|\.blog\.fc2\.com)?/gi, '[upstream]')
    .replace(/ビックフラワー/g, '[upstream]')
    .trim();
}

export function buildGitHubIssueBody(alert: {
  postId: string;
  postTitle: string;
  isoDate: string;
  reason: string;
  fallbackStatus: FallbackStatus;
  fallbackItemCount: number;
  rawExcerpt: string;
}): string {
  const statusMap: Record<FallbackStatus, string> = {
    workers_ai_ok: `已由 Cloudflare Workers AI 免费层自动兜底（提取 ${alert.fallbackItemCount} 种切花）`,
    openrouter_ok: `已由 OpenRouter (DeepSeek) 自动兜底（提取 ${alert.fallbackItemCount} 种切花）`,
    anthropic_ok: `已由备用模型自动兜底（提取 ${alert.fallbackItemCount} 种切花）`,
    failed: '自动兜底失败（前台保留了规则或上一期数据，需尽快排查）',
  };

  const sanitizedExcerpt = sanitizeTextForPublicIssue(alert.rawExcerpt).slice(0, 1200);
  const sanitizedTitle = sanitizeTextForPublicIssue(alert.postTitle);
  const sanitizedReason = sanitizeTextForPublicIssue(alert.reason);

  return [
    `## 解析器异常记录（自动生成）`,
    ``,
    `| 字段 | 内容 |`,
    `| --- | --- |`,
    `| 批次 ID | \`${alert.postId}\` |`,
    `| 日期 | ${alert.isoDate || '未知'} |`,
    `| 标题 | ${sanitizedTitle} |`,
    `| 触发原因 | ${sanitizedReason} |`,
    `| 兜底状态 | ${statusMap[alert.fallbackStatus]} |`,
    ``,
    `### 脱敏格式样本（仅用于定位 \`src/worker/parser.ts\` 规则差异）`,
    ``,
    '```text',
    sanitizedExcerpt,
    '```',
    ``,
    `### 待办清单`,
    `- [ ] 检查 \`src/worker/parser.ts\` 规则边界与过滤条件`,
    `- [ ] 补充回归测试用例到 \`tests/parser.test.ts\``,
    `- [ ] 验证线上批次恢复为 \`parser_mode = 'rule'\` 并关闭本 Issue`,
  ].join('\n');
}

interface GitHubIssueRef {
  number: number;
  title: string;
  html_url: string;
}

async function findOpenParserAlertIssue(
  repo: string,
  token: string,
  postId: string,
): Promise<GitHubIssueRef | null> {
  const res = await fetch(
    `https://api.github.com/repos/${repo}/issues?state=open&labels=parser-alert&per_page=30`,
    {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'bigflower-today-worker/1.0',
        'X-GitHub-Api-Version': '2022-11-28',
      },
    },
  );
  if (!res.ok) return null;
  const issues = (await res.json()) as GitHubIssueRef[];
  return issues.find((i) => i.title.includes(postId)) ?? null;
}

/**
 * Automatically creates a sanitized, deduplicated GitHub Issue when a parser alert fires.
 * Requires fine-grained PAT (`GITHUB_TOKEN`) with Issues: Read and write on `GITHUB_REPO`.
 */
export async function createParserAlertGitHubIssue(
  env: {
    GITHUB_TOKEN?: string;
    GITHUB_REPO?: string;
  },
  alert: {
    postId: string;
    postTitle: string;
    isoDate: string;
    reason: string;
    fallbackStatus: FallbackStatus;
    fallbackItemCount: number;
    rawExcerpt: string;
  },
): Promise<{ created: boolean; issueUrl?: string }> {
  const token = env.GITHUB_TOKEN?.trim();
  const repo = env.GITHUB_REPO?.trim();
  if (!token || !repo) return { created: false };

  try {
    const existing = await findOpenParserAlertIssue(repo, token, alert.postId);
    if (existing) {
      return { created: false, issueUrl: existing.html_url };
    }

    const prefix =
      alert.fallbackStatus === 'failed' ? '[Parser Alert · 兜底失败]' : '[Parser Alert]';
    const title = `${prefix} ${alert.isoDate || ''} 解析异常 (${alert.postId})`.replace(
      /\s+/g,
      ' ',
    );

    const res = await fetch(`https://api.github.com/repos/${repo}/issues`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json',
        'User-Agent': 'bigflower-today-worker/1.0',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      body: JSON.stringify({
        title,
        body: buildGitHubIssueBody(alert),
        labels: ['parser-alert', 'automated'],
      }),
    });

    if (!res.ok) {
      console.error('GitHub issue creation failed:', res.status, await res.text());
      return { created: false };
    }

    const created = (await res.json()) as GitHubIssueRef;
    return { created: true, issueUrl: created.html_url };
  } catch (err) {
    console.error('Failed to create GitHub issue:', err);
    return { created: false };
  }
}

export async function commentGitHubIssueRecovery(
  env: {
    GITHUB_TOKEN?: string;
    GITHUB_REPO?: string;
  },
  info: {
    postId: string;
    fallbackStatus: FallbackStatus | 'rule';
    itemCount: number;
  },
): Promise<boolean> {
  const token = env.GITHUB_TOKEN?.trim();
  const repo = env.GITHUB_REPO?.trim();
  if (!token || !repo) return false;

  try {
    const existing = await findOpenParserAlertIssue(repo, token, info.postId);
    if (!existing) return false;

    const statusText =
      info.fallbackStatus === 'rule'
        ? `规则解析器已恢复正常（提取 ${info.itemCount} 种切花）。`
        : `自动重试兜底已成功恢复（mode=\`${info.fallbackStatus}\`，提取 ${info.itemCount} 种切花），前台展示正常；仍建议抽空更新 \`src/worker/parser.ts\` 彻底消除告警。`;

    const res = await fetch(
      `https://api.github.com/repos/${repo}/issues/${existing.number}/comments`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'Content-Type': 'application/json',
          'User-Agent': 'bigflower-today-worker/1.0',
          'X-GitHub-Api-Version': '2022-11-28',
        },
        body: JSON.stringify({ body: `🔄 **自动状态更新**：${statusText}` }),
      },
    );
    return res.ok;
  } catch (err) {
    console.error('Failed to comment on GitHub issue:', err);
    return false;
  }
}

export async function sendParserAlertEmail(
  env: {
    EMAIL?: SendEmailBinding;
    ALERT_FROM_EMAIL?: string;
    ALERT_TO_EMAIL?: string;
  },
  alert: {
    postTitle: string;
    postUrl: string;
    isoDate: string;
    reason: string;
    fallbackStatus: FallbackStatus;
    fallbackItemCount: number;
    rawExcerpt: string;
    isRecovery?: boolean;
    issueUrl?: string;
  },
): Promise<boolean> {
  if (!env.EMAIL) return false;
  const from = env.ALERT_FROM_EMAIL?.trim() || 'alert@dawnlight-flora.com';
  const to = env.ALERT_TO_EMAIL?.trim() || 'hanzhangzhai@gmail.com';

  const statusLine =
    alert.fallbackStatus === 'workers_ai_ok'
      ? `已由 Cloudflare Workers AI 免费层自动兜底（提取 ${alert.fallbackItemCount} 种切花，前台访问不受影响）`
      : alert.fallbackStatus === 'openrouter_ok'
        ? `已由 OpenRouter DeepSeek 自动兜底（提取 ${alert.fallbackItemCount} 种切花，前台访问不受影响）`
        : alert.fallbackStatus === 'anthropic_ok'
          ? `已由备用模型自动兜底（提取 ${alert.fallbackItemCount} 种切花）`
          : '自动兜底未能提取出切花（已保留规则/上一期好数据，未覆盖前台）';

  const subject = alert.isRecovery
    ? `[解析器已自动恢复] ${alert.postTitle}（兜底提取 ${alert.fallbackItemCount} 种）`
    : alert.fallbackStatus === 'failed'
      ? `[解析器告警-兜底失败] ${alert.postTitle} 解析异常`
      : `[解析器告警] ${alert.postTitle} 格式变化（已自动兜底 ${alert.fallbackItemCount} 种）`;

  const issueLine = alert.issueUrl ? `GitHub Issue：${alert.issueUrl}` : '';

  const text = [
    alert.isRecovery
      ? `之前兜底失败的批次已在定时重试中自动恢复，仍建议抽空检查 src/worker/parser.ts：`
      : `进货单解析器检测到异常，请抽空更新 src/worker/parser.ts：`,
    ``,
    `文章标题：${alert.postTitle} (${alert.isoDate})`,
    `原文链接：${alert.postUrl}`,
    `触发原因：${alert.reason}`,
    `兜底状态：${statusLine}`,
    issueLine,
    ``,
    `--- 原文前段样本（可直接复制修复 parser.ts） ---`,
    alert.rawExcerpt,
  ]
    .filter((line) => line !== undefined)
    .join('\n');

  const html = `
    <div style="font-family:-apple-system,BlinkMacSystemFont,'Noto Sans SC',sans-serif;line-height:1.6;color:#1e2a22;max-width:680px">
      <h2 style="margin:0 0 12px;color:${alert.isRecovery ? '#2c6b4f' : '#b8451f'}">${alert.isRecovery ? '解析器已自动恢复' : '解析器告警'}</h2>
      <p style="margin:0 0 12px">${
        alert.isRecovery
          ? '此前兜底失败的批次已在后续定时任务中自动恢复，仍建议抽空检查 <code>src/worker/parser.ts</code>。'
          : '检测到进货单格式疑似变化，请及时更新 <code>src/worker/parser.ts</code>。'
      }</p>
      <table style="border-collapse:collapse;width:100%;margin-bottom:14px;font-size:14px">
        <tr><td style="padding:6px 10px;background:#f4efe6;font-weight:600;width:96px">文章标题</td><td style="padding:6px 10px;border:1px solid #e6dfd3">${escapeHtml(alert.postTitle)} (${escapeHtml(alert.isoDate)})</td></tr>
        <tr><td style="padding:6px 10px;background:#f4efe6;font-weight:600">原文链接</td><td style="padding:6px 10px;border:1px solid #e6dfd3"><a href="${escapeHtml(alert.postUrl)}">${escapeHtml(alert.postUrl)}</a></td></tr>
        <tr><td style="padding:6px 10px;background:#f4efe6;font-weight:600">触发原因</td><td style="padding:6px 10px;border:1px solid #e6dfd3">${escapeHtml(alert.reason)}</td></tr>
        <tr><td style="padding:6px 10px;background:#f4efe6;font-weight:600">兜底状态</td><td style="padding:6px 10px;border:1px solid #e6dfd3">${escapeHtml(statusLine)}</td></tr>
        ${alert.issueUrl ? `<tr><td style="padding:6px 10px;background:#f4efe6;font-weight:600">追踪 Issue</td><td style="padding:6px 10px;border:1px solid #e6dfd3"><a href="${escapeHtml(alert.issueUrl)}">${escapeHtml(alert.issueUrl)}</a></td></tr>` : ''}
      </table>
      <div style="font-size:13px;font-weight:600;margin-bottom:6px">原文前段样本：</div>
      <pre style="background:#faf7f2;border:1px solid #e6dfd3;border-radius:8px;padding:12px;font-size:12px;white-space:pre-wrap;overflow-x:auto">${escapeHtml(alert.rawExcerpt)}</pre>
    </div>
  `;

  try {
    await env.EMAIL.send({
      from: { email: from, name: '朝花手帖 解析监控' },
      to,
      subject,
      text,
      html,
    });
    return true;
  } catch (err) {
    console.error('Failed to send parser alert email:', err);
    return false;
  }
}

export async function sendParserAlertWebhook(
  webhookUrl: string | undefined,
  alert: {
    postTitle: string;
    postUrl: string;
    reason: string;
    fallbackStatus: string;
    fallbackItemCount: number;
  },
): Promise<void> {
  const url = webhookUrl?.trim();
  if (!url) return;

  const statusText =
    alert.fallbackStatus === 'workers_ai_ok'
      ? `已由 Workers AI 免费层自动兜底（提取 ${alert.fallbackItemCount} 种）`
      : alert.fallbackStatus === 'openrouter_ok'
        ? `已由 OpenRouter DeepSeek 自动兜底（提取 ${alert.fallbackItemCount} 种）`
        : '自动兜底失败，请尽快查看原文';

  const message = `[解析器告警] ${alert.postTitle}\n原因：${alert.reason}\n状态：${statusText}\n原文：${alert.postUrl}\n请及时更新 src/worker/parser.ts。`;

  try {
    await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        content: message,
        text: message,
        title: '解析器告警',
        body: message,
      }),
    });
  } catch {
    // Best-effort
  }
}
