/**
 * Optional local semantic reranker for memory recall. It uses the BGE-small
 * embedding model plus the quantized MS MARCO cross-encoder already cached by
 * Clone AI, through the optional onnxruntime-node installation. No network,
 * cloud provider, or model call leaves this machine. When the runtime or model
 * files are absent the caller falls back to the existing lexical recall.
 *
 * 可选的本地语义重排器。它通过可选的 onnxruntime-node，使用 Clone AI 已缓存的
 * BGE-small 向量模型与量化 MS MARCO 交叉编码器。全程离线，不联网、不调用云模型；
 * 运行时或模型文件缺失时，调用方回退到既有词法召回。
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";

export interface SemanticRerankDocument {
  id: string;
  text: string;
}

/** Minimal semantic backend contract used by the store and deterministic tests. 存储与确定性测试使用的最小语义后端契约。 */
export interface SemanticReranker {
  readonly modelId: string;
  embedDocuments(texts: readonly string[]): Promise<Float32Array[]>;
  embedQuery(query: string): Promise<Float32Array>;
  rerank(query: string, documents: readonly SemanticRerankDocument[]): Promise<number[]>;
}

const BGE_MODEL_ID = "bge-small-en-v1.5";
const CROSS_ENCODER_PREFIX = "ms-marco-";
const QUERY_PREFIX = "Represent this sentence for searching relevant passages: ";
const EMBED_MAX_TOKENS = 192;
const RERANK_MAX_TOKENS = 384;

interface TokenizerSpec {
  model: {
    vocab: Record<string, number>;
    continuing_subword_prefix?: string;
    max_input_chars_per_word?: number;
  };
}

/**
 * Pure TypeScript BERT WordPiece tokenizer for the cached English models.
 * Keeping it here avoids a second native tokenizer dependency; tests pin it
 * against the Hugging Face tokenizer output.
 *
 * 面向缓存英文模型的纯 TypeScript BERT WordPiece 分词器。放在这里可避免再引入
 * 原生分词依赖；测试会用 Hugging Face 分词器的输出校验它。
 */
export class LocalWordPieceTokenizer {
  readonly #vocab: Record<string, number>;
  readonly #prefix: string;
  readonly #maxChars: number;
  readonly #cls: number;
  readonly #sep: number;
  readonly #unk: number;

  constructor(spec: TokenizerSpec) {
    this.#vocab = spec.model.vocab;
    this.#prefix = spec.model.continuing_subword_prefix ?? "##";
    this.#maxChars = spec.model.max_input_chars_per_word ?? 100;
    this.#cls = this.#vocab["[CLS]"] ?? 101;
    this.#sep = this.#vocab["[SEP]"] ?? 102;
    this.#unk = this.#vocab["[UNK]"] ?? 100;
  }

  static fromFile(path: string): LocalWordPieceTokenizer {
    return new LocalWordPieceTokenizer(JSON.parse(readFileSync(path, "utf8")) as TokenizerSpec);
  }

  #normalize(text: string): string {
    let spaced = "";
    for (const character of text) {
      const codePoint = character.codePointAt(0) ?? 0;
      if (codePoint === 0 || codePoint === 0xfffd) continue;
      if (character === " " || character === "\t" || character === "\n" || character === "\r") spaced += " ";
      else if (/[\u3400-\u9fff]/.test(character)) spaced += ` ${character} `;
      else spaced += character;
    }
    return spaced.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
  }

  #basicTokens(text: string): string[] {
    const tokens: string[] = [];
    let current = "";
    for (const character of this.#normalize(text)) {
      if (character === " ") {
        if (current.length > 0) tokens.push(current);
        current = "";
      } else if (/[\p{L}\p{N}]/u.test(character)) {
        current += character;
      } else {
        if (current.length > 0) tokens.push(current);
        current = "";
        tokens.push(character);
      }
    }
    if (current.length > 0) tokens.push(current);
    return tokens;
  }

  #wordPiece(token: string): number[] {
    if ([...token].length > this.#maxChars) return [this.#unk];
    const characters = [...token];
    let start = 0;
    const pieces: number[] = [];
    while (start < characters.length) {
      let end = characters.length;
      let found: number | undefined;
      while (start < end) {
        const piece = (start > 0 ? this.#prefix : "") + characters.slice(start, end).join("");
        if (Object.hasOwn(this.#vocab, piece)) {
          found = this.#vocab[piece];
          break;
        }
        end -= 1;
      }
      if (found === undefined) return [this.#unk];
      pieces.push(found);
      start = end;
    }
    return pieces;
  }

  #core(text: string): number[] {
    const ids: number[] = [];
    for (const token of this.#basicTokens(text)) for (const id of this.#wordPiece(token)) ids.push(id);
    return ids;
  }

  /** Encodes one sequence with [CLS]/[SEP] and right truncation. 编码单序列，加 [CLS]/[SEP] 并右侧截断。 */
  encode(text: string, maxLength: number): number[] {
    const ids = [this.#cls, ...this.#core(text), this.#sep];
    return ids.length <= maxLength ? ids : [...ids.slice(0, maxLength - 1), this.#sep];
  }

  /** Encodes a query/document pair using BERT segment ids. 用 BERT 分段编号编码查询/文档对。 */
  encodePair(query: string, document: string, maxLength: number): { ids: number[]; types: number[] } {
    let queryIds = this.#core(query);
    let documentIds = this.#core(document);
    while (queryIds.length + documentIds.length + 3 > maxLength) {
      if (documentIds.length > queryIds.length) documentIds = documentIds.slice(0, -1);
      else queryIds = queryIds.slice(0, -1);
    }
    const ids = [this.#cls, ...queryIds, this.#sep, ...documentIds, this.#sep];
    const types = [...queryIds.map(() => 0), 0, 0, ...documentIds.map(() => 1), 1];
    return { ids, types };
  }
}

type OnnxValue = { data: ArrayLike<number>; dims: readonly number[] };
type OnnxSession = { run(feeds: Record<string, unknown>): Promise<Record<string, OnnxValue>> };
interface OnnxModule {
  Tensor: new (type: "int64", data: BigInt64Array, dims: readonly number[]) => unknown;
  InferenceSession: { create(path: string, options: { intraOpNumThreads: number }): Promise<OnnxSession> };
}

function makeInputs(
  ort: OnnxModule,
  idsList: readonly number[][],
  typesList?: readonly number[][],
  padId = 0,
): Record<string, unknown> {
  const batch = idsList.length;
  const sequence = Math.max(1, ...idsList.map((ids) => ids.length));
  const ids = new BigInt64Array(batch * sequence).fill(BigInt(padId));
  const mask = new BigInt64Array(batch * sequence);
  const types = new BigInt64Array(batch * sequence);
  for (let i = 0; i < batch; i += 1) {
    const row = idsList[i]!;
    for (let j = 0; j < row.length; j += 1) {
      ids[i * sequence + j] = BigInt(row[j]!);
      mask[i * sequence + j] = 1n;
      types[i * sequence + j] = BigInt(typesList?.[i]?.[j] ?? 0);
    }
  }
  return {
    input_ids: new ort.Tensor("int64", ids, [batch, sequence]),
    attention_mask: new ort.Tensor("int64", mask, [batch, sequence]),
    token_type_ids: new ort.Tensor("int64", types, [batch, sequence]),
  };
}

class LocalOnnxSemanticReranker implements SemanticReranker {
  readonly modelId = "bge-small-en-v1.5:ms-marco-minilm-l6-v2";
  readonly #ort: OnnxModule;
  readonly #embedTokenizer: LocalWordPieceTokenizer;
  readonly #rerankTokenizer: LocalWordPieceTokenizer;
  readonly #embedSession: OnnxSession;
  readonly #rerankSession: OnnxSession;
  readonly #embeddingDimension: number;

  private constructor(options: {
    ort: OnnxModule;
    embedTokenizer: LocalWordPieceTokenizer;
    rerankTokenizer: LocalWordPieceTokenizer;
    embedSession: OnnxSession;
    rerankSession: OnnxSession;
    embeddingDimension: number;
  }) {
    this.#ort = options.ort;
    this.#embedTokenizer = options.embedTokenizer;
    this.#rerankTokenizer = options.rerankTokenizer;
    this.#embedSession = options.embedSession;
    this.#rerankSession = options.rerankSession;
    this.#embeddingDimension = options.embeddingDimension;
  }

  static async create(modelsDirectory: string, runtimeDirectory: string, threads: number): Promise<LocalOnnxSemanticReranker> {
    const runtimeRequire = createRequire(join(runtimeDirectory, "package.json"));
    const ort = runtimeRequire("onnxruntime-node") as OnnxModule;
    const embeddingDirectory = join(modelsDirectory, BGE_MODEL_ID);
    const embeddingModel = join(embeddingDirectory, "model_optimized.onnx");
    const crossEncoderDirectory = readdirSync(modelsDirectory)
      .filter((name) => name.startsWith(CROSS_ENCODER_PREFIX))
      .map((name) => join(modelsDirectory, name))
      .find((directory) => {
        try {
          return statSync(join(directory, "model_quantized.onnx")).isFile();
        } catch {
          return false;
        }
      });
    if (crossEncoderDirectory === undefined) throw new Error("MS MARCO cross-encoder is not cached.");
    const crossEncoderModel = join(crossEncoderDirectory, "model_quantized.onnx");
    const embedSession = await ort.InferenceSession.create(embeddingModel, { intraOpNumThreads: threads });
    const rerankSession = await ort.InferenceSession.create(crossEncoderModel, { intraOpNumThreads: threads });
    const config = JSON.parse(readFileSync(join(embeddingDirectory, "config.json"), "utf8")) as { hidden_size?: number };
    return new LocalOnnxSemanticReranker({
      ort,
      embedTokenizer: LocalWordPieceTokenizer.fromFile(join(embeddingDirectory, "tokenizer.json")),
      rerankTokenizer: LocalWordPieceTokenizer.fromFile(join(crossEncoderDirectory, "tokenizer.json")),
      embedSession,
      rerankSession,
      embeddingDimension: config.hidden_size ?? 384,
    });
  }

  async embedDocuments(texts: readonly string[]): Promise<Float32Array[]> {
    if (texts.length === 0) return [];
    const encoded = texts.map((text) => this.#embedTokenizer.encode(text, EMBED_MAX_TOKENS));
    const vectors: Float32Array[] = [];
    const dimension = this.#embeddingDimension;
    for (let start = 0; start < encoded.length; start += 32) {
      const batch = encoded.slice(start, start + 32);
      const result = await this.#embedSession.run(makeInputs(this.#ort, batch));
      const hidden = result.last_hidden_state ?? Object.values(result)[0];
      if (hidden === undefined) throw new Error("Embedding model returned no hidden state.");
      const sequence = hidden.dims[1] ?? 1;
      for (let i = 0; i < batch.length; i += 1) {
        const vector = new Float32Array(dimension);
        let norm = 0;
        for (let j = 0; j < dimension; j += 1) {
          const value = Number(hidden.data[i * sequence * dimension + j] ?? 0);
          vector[j] = value;
          norm += value * value;
        }
        const scale = norm > 0 ? 1 / Math.sqrt(norm) : 1;
        for (let j = 0; j < dimension; j += 1) vector[j] = vector[j]! * scale;
        vectors.push(vector);
      }
    }
    return vectors;
  }

  async embedQuery(query: string): Promise<Float32Array> {
    const vectors = await this.embedDocuments([`${QUERY_PREFIX}${query}`]);
    const vector = vectors[0];
    if (vector === undefined) throw new Error("Embedding model returned no query vector.");
    return vector;
  }

  async rerank(query: string, documents: readonly SemanticRerankDocument[]): Promise<number[]> {
    if (documents.length === 0) return [];
    const pairs = documents.map((document) => this.#rerankTokenizer.encodePair(query, document.text, RERANK_MAX_TOKENS));
    const scores: number[] = [];
    for (let start = 0; start < pairs.length; start += 16) {
      const batch = pairs.slice(start, start + 16);
      const result = await this.#rerankSession.run(makeInputs(this.#ort, batch.map((pair) => pair.ids), batch.map((pair) => pair.types)));
      const logits = result.logits ?? Object.values(result)[0];
      if (logits === undefined) throw new Error("Cross-encoder returned no logits.");
      for (let i = 0; i < batch.length; i += 1) scores.push(Number(logits.data[i] ?? Number.NEGATIVE_INFINITY));
    }
    return scores;
  }
}

let sharedReranker: Promise<SemanticReranker | null> | undefined;

/**
 * Loads the shared local reranker when models and the optional runtime exist.
 * Returns null instead of throwing so every caller keeps the lexical fallback.
 *
 * 当模型与可选运行时都存在时加载共享本地重排器；缺失时返回 null 而不抛错，
 * 让所有调用方保持词法回退。
 */
export function getDefaultSemanticReranker(): Promise<SemanticReranker | null> {
  if (sharedReranker !== undefined) return sharedReranker;
  const flag = (process.env.CLONE_AI_SEMANTIC_RETRIEVAL ?? "auto").toLowerCase();
  if (flag === "off" || flag === "0" || flag === "false" || flag === "disabled") {
    sharedReranker = Promise.resolve(null);
    return sharedReranker;
  }
  const modelsDirectory = process.env.CLONE_AI_SEMANTIC_MODELS_DIR ?? join(homedir(), ".cache", "clone-ai", "models");
  const runtimeDirectory = process.env.CLONE_AI_ONNX_RUNTIME_DIR ?? join(homedir(), ".cache", "clone-ai", "runtime");
  sharedReranker = (async () => {
    try {
      if (!existsSync(join(runtimeDirectory, "package.json"))) return null;
      const embeddingDirectory = join(modelsDirectory, BGE_MODEL_ID);
      if (!existsSync(join(embeddingDirectory, "model_optimized.onnx")) || !existsSync(join(embeddingDirectory, "tokenizer.json"))) return null;
      if (!existsSync(modelsDirectory)) return null;
      const crossEncoderDirectory = readdirSync(modelsDirectory).find((name) => name.startsWith(CROSS_ENCODER_PREFIX));
      if (crossEncoderDirectory === undefined) return null;
      const requestedThreads = Number(process.env.CLONE_AI_ONNX_THREADS ?? "8");
      const threads = Number.isFinite(requestedThreads) ? Math.max(1, Math.min(16, Math.floor(requestedThreads))) : 8;
      return await LocalOnnxSemanticReranker.create(modelsDirectory, runtimeDirectory, threads);
    } catch {
      return null;
    }
  })();
  return sharedReranker;
}
