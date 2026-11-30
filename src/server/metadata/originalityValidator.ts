/**
 * originalityValidator.ts
 * Validates AI-generated YouTube metadata structure and strictly rejects
 * verbatim copying, hashtag copying, and simple synonym paraphrases of
 * the source Instagram Reel caption.
 */

export interface YouTubeCategoryOption {
  id: string;
  name: string;
}

export const YOUTUBE_CATEGORIES: readonly YouTubeCategoryOption[] = [
  { id: '1', name: 'Film & Animation' },
  { id: '2', name: 'Autos & Vehicles' },
  { id: '10', name: 'Music' },
  { id: '15', name: 'Pets & Animals' },
  { id: '17', name: 'Sports' },
  { id: '19', name: 'Travel & Events' },
  { id: '20', name: 'Gaming' },
  { id: '22', name: 'People & Blogs' },
  { id: '23', name: 'Comedy' },
  { id: '24', name: 'Entertainment' },
  { id: '25', name: 'News & Politics' },
  { id: '26', name: 'Howto & Style' },
  { id: '27', name: 'Education' },
  { id: '28', name: 'Science & Technology' },
] as const;

const CATEGORY_ALIASES: Record<string, YouTubeCategoryOption> = {
  film: YOUTUBE_CATEGORIES[0],
  animation: YOUTUBE_CATEGORIES[0],
  'film & animation': YOUTUBE_CATEGORIES[0],
  autos: YOUTUBE_CATEGORIES[1],
  automotive: YOUTUBE_CATEGORIES[1],
  vehicles: YOUTUBE_CATEGORIES[1],
  'autos & vehicles': YOUTUBE_CATEGORIES[1],
  music: YOUTUBE_CATEGORIES[2],
  pets: YOUTUBE_CATEGORIES[3],
  animals: YOUTUBE_CATEGORIES[3],
  wildlife: YOUTUBE_CATEGORIES[3],
  'pets & animals': YOUTUBE_CATEGORIES[3],
  sports: YOUTUBE_CATEGORIES[4],
  travel: YOUTUBE_CATEGORIES[5],
  'travel & events': YOUTUBE_CATEGORIES[5],
  gaming: YOUTUBE_CATEGORIES[6],
  people: YOUTUBE_CATEGORIES[7],
  blogs: YOUTUBE_CATEGORIES[7],
  'people & blogs': YOUTUBE_CATEGORIES[7],
  comedy: YOUTUBE_CATEGORIES[8],
  entertainment: YOUTUBE_CATEGORIES[9],
  news: YOUTUBE_CATEGORIES[10],
  politics: YOUTUBE_CATEGORIES[10],
  'news & politics': YOUTUBE_CATEGORIES[10],
  howto: YOUTUBE_CATEGORIES[11],
  'how-to': YOUTUBE_CATEGORIES[11],
  style: YOUTUBE_CATEGORIES[11],
  diy: YOUTUBE_CATEGORIES[11],
  'howto & style': YOUTUBE_CATEGORIES[11],
  education: YOUTUBE_CATEGORIES[12],
  science: YOUTUBE_CATEGORIES[13],
  technology: YOUTUBE_CATEGORIES[13],
  tech: YOUTUBE_CATEGORIES[13],
  'science & technology': YOUTUBE_CATEGORIES[13],
};

export function resolveYouTubeCategory(rawCategory?: string | null): YouTubeCategoryOption {
  const clean = (rawCategory || '').trim().toLowerCase();
  if (!clean) return { id: '24', name: 'Entertainment' };

  const byId = YOUTUBE_CATEGORIES.find((c) => c.id === clean);
  if (byId) return byId;

  const byName = YOUTUBE_CATEGORIES.find((c) => c.name.toLowerCase() === clean);
  if (byName) return byName;

  if (CATEGORY_ALIASES[clean]) {
    return CATEGORY_ALIASES[clean];
  }

  for (const [alias, opt] of Object.entries(CATEGORY_ALIASES)) {
    if (clean.includes(alias)) return opt;
  }

  return { id: '24', name: 'Entertainment' };
}

const STOP_WORDS = new Set([
  'a', 'an', 'the', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
  'to', 'of', 'in', 'on', 'at', 'for', 'from', 'by', 'with', 'about',
  'as', 'into', 'this', 'that', 'these', 'those', 'it', 'its', 'you',
  'your', 'we', 'they', 'their', 'he', 'she', 'his', 'her', 'and', 'or',
  'but', 'if', 'so', 'not', 'no', 'can', 'could', 'will', 'would', 'should',
  'just', 'very', 'here', 'there', 'than', 'then', 'up', 'out', 'off',
  'how', 'why', 'what', 'when', 'where', 'who', 'which',
]);

const GENERIC_FORMAT_HASHTAGS = new Set([
  '#shorts',
  '#short',
  '#reels',
  '#reel',
  '#viral',
  '#fyp',
  '#trending',
]);

/**
 * Canonical concept groups to detect simple synonym swaps / shallow rewording
 * of Instagram captions.
 */
const SYNONYM_CANONICAL_GROUPS: string[][] = [
  ['nearly', 'almost', 'barely', 'practically', 'closely'],
  ['drown', 'submerge', 'sink', 'suffocate'],
  ['get', 'grab', 'fetch', 'collect', 'reach', 'obtain', 'catch'],
  ['food', 'meal', 'snack', 'eat', 'eating'],
  ['make', 'create', 'build', 'craft', 'produce', 'forge', 'turn'],
  ['tiny', 'small', 'little', 'mini', 'miniature'],
  ['huge', 'giant', 'massive', 'enormous', 'gigantic', 'big'],
  ['use', 'utilize', 'employ', 'apply'],
  ['show', 'reveal', 'demonstrate', 'display', 'expose', 'explain'],
  ['secret', 'hidden', 'mystery', 'concealed', 'unknown'],
  ['disappear', 'vanish', 'fade', 'invisible'],
  ['amazing', 'incredible', 'unbelievable', 'shocking', 'insane', 'wild'],
  ['researcher', 'scientist', 'expert', 'biologist'],
  ['discover', 'find', 'uncover', 'spot', 'detect'],
  ['hold', 'suppress', 'stop', 'trap', 'keep'],
  ['fast', 'quick', 'rapid', 'swift', 'instant', 'blink'],
  ['deadly', 'fatal', 'lethal', 'dangerous'],
  ['weird', 'strange', 'bizarre', 'unusual', 'odd'],
  ['dump', 'pour', 'drop', 'spill', 'throw'],
  ['fire', 'magma', 'lava', 'molten'],
  ['bug', 'insect', 'beetle', 'creature'],
  ['watch', 'look', 'see', 'observe', 'witness'],
  ['happen', 'occur', 'transpire'],
  ['swallow', 'ingest', 'consume', 'gulp'],
  ['hire', 'employ', 'recruit', 'sign'],
];

const SYNONYM_MAP = new Map<string, string>();
for (const group of SYNONYM_CANONICAL_GROUPS) {
  const root = `syn_${group[0]}`;
  for (const term of group) {
    SYNONYM_MAP.set(term, root);
  }
}

function normalizeTextForCompare(raw: string): string {
  return raw
    .replace(/@[A-Za-z0-9_.]+/g, ' ')
    .replace(/#[A-Za-z0-9_]+/g, ' ')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function stemToken(token: string): string {
  if (token.length <= 3) return token;
  if (token.endsWith('ing') && token.length > 5) return token.slice(0, -3);
  if (token.endsWith('ies') && token.length > 4) return `${token.slice(0, -3)}y`;
  if (token.endsWith('ed') && token.length > 4) return token.slice(0, -2);
  if (token.endsWith('es') && token.length > 4) return token.slice(0, -2);
  if (token.endsWith('ly') && token.length > 4) return token.slice(0, -2);
  if (token.endsWith('s') && !token.endsWith('ss') && token.length > 3) return token.slice(0, -1);
  return token;
}

function canonicalToken(token: string): string {
  const stemmed = stemToken(token);
  return SYNONYM_MAP.get(token) || SYNONYM_MAP.get(stemmed) || stemmed;
}

function extractRawWords(raw: string): string[] {
  const norm = normalizeTextForCompare(raw);
  if (!norm) return [];
  return norm.split(/\s+/).filter(Boolean);
}

function extractContentTokens(raw: string): string[] {
  return extractRawWords(raw).filter((w) => w.length > 1 && !STOP_WORDS.has(w));
}

function extractHashtags(raw?: string | null): string[] {
  if (!raw) return [];
  const matches = raw.match(/#[A-Za-z0-9_]+/g) || [];
  return Array.from(new Set(matches.map((h) => h.toLowerCase())));
}

function extractSentences(raw: string): string[] {
  return raw
    .split(/[\n.!?]+/)
    .map((s) => normalizeTextForCompare(s))
    .filter((s) => s.split(/\s+/).filter(Boolean).length >= 3);
}

function buildNgrams(words: string[], n: number): string[] {
  const out: string[] = [];
  for (let i = 0; i <= words.length - n; i++) {
    out.push(words.slice(i, i + n).join(' '));
  }
  return out;
}

function longestCommonSubsequenceLength(a: string[], b: string[]): number {
  const m = a.length;
  const n = b.length;
  if (m === 0 || n === 0) return 0;
  const dp = new Array<number>(n + 1).fill(0);
  for (let i = 1; i <= m; i++) {
    let prev = 0;
    for (let j = 1; j <= n; j++) {
      const temp = dp[j];
      if (a[i - 1] === b[j - 1]) {
        dp[j] = prev + 1;
      } else {
        dp[j] = Math.max(dp[j], dp[j - 1]);
      }
      prev = temp;
    }
  }
  return dp[n];
}

export interface OriginalityValidationResult {
  passed: boolean;
  similarityScore: number;
  reasons: string[];
  matchedPhrases: string[];
  matchedHashtags: string[];
  regenerationGuidance: string | null;
}

export class MetadataOriginalityValidator {
  /**
   * Validates originality of generated YouTube metadata against the original Instagram caption.
   * Rejects verbatim matches, copied sentences/phrases, copied Instagram hashtags,
   * creator attribution leaks, placeholder strings, and simple synonym replacements.
   */
  static validate(input: {
    originalCaption?: string | null;
    title: string;
    description: string;
    hashtags: string[];
    keywords?: string[];
  }): OriginalityValidationResult {
    const reasons: string[] = [];
    const matchedPhrases: string[] = [];
    const matchedHashtags: string[] = [];

    const title = (input.title || '').trim();
    const description = (input.description || '').trim();
    const originalCaption = (input.originalCaption || '').trim();

    // 1. Structural & compliance checks independent of source caption
    if (!title || title.length > 100) {
      reasons.push(
        !title
          ? 'Generated YouTube title is empty.'
          : `Generated YouTube title exceeds 100 characters (${title.length}).`
      );
    }

    if (/^(?:instagram\s+)?reel\s*#[A-Za-z0-9_-]+$/i.test(title) || /^reel\s+[A-Za-z0-9_-]+$/i.test(title)) {
      reasons.push(`Title "${title}" is a generic Reel placeholder rather than video-grounded metadata.`);
    }

    const forbiddenLeakPatterns = [
      /@[A-Za-z0-9_.]+/,
      /\bcredits?\s*(?:to|:)\b/i,
      /\boriginal\s+creator\b/i,
    ];
    for (const pattern of forbiddenLeakPatterns) {
      if (pattern.test(title) || pattern.test(description)) {
        reasons.push('Generated metadata contains creator handle or attribution leakage.');
        break;
      }
    }

    if (!description || description.length < 15) {
      reasons.push('Generated YouTube description is missing or too short.');
    }

    if (!Array.isArray(input.hashtags) || input.hashtags.length < 3 || input.hashtags.length > 5) {
      reasons.push(`Generated hashtags must contain 3 to 5 tags (got ${input.hashtags?.length ?? 0}).`);
    }

    // Strip meaningless IG placeholder strings like "Reel #Dg..."
    const isIgPlaceholder = /^(?:instagram\s+)?reel\s*#[A-Za-z0-9_-]+$/i.test(originalCaption);
    const igNorm = isIgPlaceholder ? '' : normalizeTextForCompare(originalCaption);
    const igContentTokens = isIgPlaceholder ? [] : extractContentTokens(originalCaption);
    const igHashtags = extractHashtags(originalCaption).filter((h) => !GENERIC_FORMAT_HASHTAGS.has(h));

    // Check hashtag copying against original Instagram caption
    if (igHashtags.length > 0) {
      const igTagSet = new Set(igHashtags);
      const allGeneratedTags = Array.from(
        new Set([
          ...input.hashtags.map((h) => h.trim().toLowerCase()),
          ...extractHashtags(description),
        ])
      ).filter((h) => !GENERIC_FORMAT_HASHTAGS.has(h));

      for (const h of allGeneratedTags) {
        if (igTagSet.has(h)) {
          matchedHashtags.push(h);
        }
      }

      if (matchedHashtags.length > 0) {
        reasons.push(
          `Copied Instagram caption hashtag(s): ${matchedHashtags.join(', ')}. Generate distinct YouTube-native hashtags.`
        );
      }
    }

    let maxSimilarity = 0;

    if (igNorm && igContentTokens.length >= 3) {
      const titleNorm = normalizeTextForCompare(title);
      const descNorm = normalizeTextForCompare(description);

      // Exact/leading caption copy checks
      const igSentences = extractSentences(originalCaption);
      for (const sent of igSentences) {
        if (sent === titleNorm) {
          matchedPhrases.push(sent);
          reasons.push('YouTube title copies a sentence directly from the Instagram caption.');
          maxSimilarity = Math.max(maxSimilarity, 1.0);
        } else if (sent.split(/\s+/).length >= 4 && descNorm.includes(sent)) {
          matchedPhrases.push(sent);
          reasons.push('YouTube description copies a sentence directly from the Instagram caption.');
          maxSimilarity = Math.max(maxSimilarity, 0.95);
        }
      }

      if (titleNorm && (igNorm === titleNorm || (igNorm.length >= 15 && titleNorm.includes(igNorm)))) {
        matchedPhrases.push(igNorm);
        reasons.push('YouTube title reproduces the original Instagram caption text.');
        maxSimilarity = Math.max(maxSimilarity, 0.95);
      }

      // Distinctive 4-word n-gram overlap check
      const igRawWords = extractRawWords(originalCaption);
      const titleRawWords = extractRawWords(title);
      const descRawWords = extractRawWords(description);
      const igFourGrams = buildNgrams(igRawWords, 4);
      for (const gram of igFourGrams) {
        if (
          titleRawWords.join(' ').includes(gram) ||
          descRawWords.join(' ').includes(gram)
        ) {
          if (!matchedPhrases.includes(gram)) matchedPhrases.push(gram);
        }
      }
      if (matchedPhrases.length > 0 && !reasons.some((r) => r.includes('copies a sentence'))) {
        reasons.push(`Metadata shares distinctive Instagram phrase(s): "${matchedPhrases[0]}".`);
        maxSimilarity = Math.max(maxSimilarity, 0.85);
      }

      // Stemmed + Synonym-Canonicalized overlap check (catches shallow word substitutions)
      const igCanon = igContentTokens.map(canonicalToken);
      const igCanonSet = new Set(igCanon);
      const titleTokensRaw = extractContentTokens(title);
      const titleCanon = titleTokensRaw.map(canonicalToken);
      const titleCanonSet = new Set(titleCanon);
      const overlappingWords: string[] = [];

      if (titleCanon.length > 0) {
        let overlapCount = 0;
        for (let idx = 0; idx < titleCanon.length; idx++) {
          if (igCanonSet.has(titleCanon[idx]) && !overlappingWords.includes(titleTokensRaw[idx])) {
            overlappingWords.push(titleTokensRaw[idx]);
          }
        }
        for (const t of titleCanonSet) {
          if (igCanonSet.has(t)) overlapCount++;
        }
        const unionSize = new Set([...igCanonSet, ...titleCanonSet]).size;
        const jaccard = unionSize > 0 ? overlapCount / unionSize : 0;
        const containmentInIg = overlapCount / igCanonSet.size;
        const containmentInTitle = overlapCount / titleCanonSet.size;
        const titleLcsLen = longestCommonSubsequenceLength(titleCanon, igCanon);
        const titleSymLcs = titleLcsLen / Math.max(1, Math.max(titleCanon.length, igCanon.length));
        const titleMinLcs = titleLcsLen / Math.max(1, Math.min(titleCanon.length, igCanon.length));
        const isShortTitleParaphrase =
          titleMinLcs >= 0.72 &&
          Math.min(titleCanon.length, igCanon.length) >= 5 &&
          titleCanon.length <= Math.ceil(igCanon.length * 1.5);

        const titleSimScore = Math.max(jaccard, (containmentInIg + containmentInTitle) / 2, titleSymLcs * 0.95);
        maxSimilarity = Math.max(maxSimilarity, titleSimScore);

        if (
          jaccard >= 0.5 ||
          (containmentInIg >= 0.68 && containmentInTitle >= 0.62) ||
          titleSymLcs >= 0.68 ||
          isShortTitleParaphrase
        ) {
          reasons.push(
            `Title closely mirrors Instagram caption wording or simple synonym replacements (similarity ${(
              Math.max(titleSimScore, isShortTitleParaphrase ? titleMinLcs : 0) * 100
            ).toFixed(0)}%; overlapping terms: ${overlappingWords.join(', ') || 'multiple'}).`
          );
        }
      }

      // Check leading description sentences for caption paraphrase / copying
      const descSentences = extractSentences(description);
      const igSentenceTokensList = igSentences.map((s) => extractContentTokens(s).map(canonicalToken));
      for (const ds of descSentences) {
        const dsCanon = extractContentTokens(ds).map(canonicalToken);
        if (dsCanon.length < 3) continue;
        const dsSet = new Set(dsCanon);

        for (const igSTokens of igSentenceTokensList) {
          if (igSTokens.length < 3) continue;
          const igSSet = new Set(igSTokens);
          let shared = 0;
          for (const t of dsSet) {
            if (igSSet.has(t)) shared++;
          }
          const union = new Set([...dsSet, ...igSSet]).size;
          const sentJaccard = union > 0 ? shared / union : 0;
          const lcsLen = longestCommonSubsequenceLength(dsCanon, igSTokens);
          const sentSymLcs = lcsLen / Math.max(1, Math.max(dsCanon.length, igSTokens.length));
          const sentMinLcs = lcsLen / Math.max(1, Math.min(dsCanon.length, igSTokens.length));
          const isShortSymmetricParaphrase =
            sentMinLcs >= 0.75 &&
            Math.min(dsCanon.length, igSTokens.length) >= 4 &&
            dsCanon.length <= Math.ceil(igSTokens.length * 1.6);

          maxSimilarity = Math.max(maxSimilarity, sentJaccard, sentSymLcs * 0.9);
          if (sentJaccard >= 0.58 || sentSymLcs >= 0.72 || isShortSymmetricParaphrase) {
            reasons.push(
              `Description sentence closely mirrors Instagram caption phrasing (similarity ${(
                Math.max(sentJaccard, sentSymLcs, isShortSymmetricParaphrase ? sentMinLcs : 0) * 100
              ).toFixed(0)}%).`
            );
            break;
          }
        }
      }
    }

    const passed = reasons.length === 0;
    const regenerationGuidance = passed
      ? null
      : `Previous metadata rejected (${reasons.join(' ')}). Write a completely fresh angle grounded in observable visual scenes, narration, and pacing without reusing Instagram wording, synonym swaps, or hashtags (${igHashtags.join(', ') || 'none'}).`;

    return {
      passed,
      similarityScore: Number(Math.min(1, Math.max(0, maxSimilarity)).toFixed(3)),
      reasons,
      matchedPhrases,
      matchedHashtags,
      regenerationGuidance,
    };
  }
}
