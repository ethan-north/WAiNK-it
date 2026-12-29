// On-device car classifier: a Stanford Cars ViT (Apache-2.0), exported to ONNX
// and quantized to INT8. It runs in the browser with onnxruntime-web, so no
// image leaves the device.

const ORT_URL = "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.22.0/dist/ort.min.js";
const ORT_WASM_BASE = "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.22.0/dist/";
const MODEL_URL = "model/car-model-int8.onnx";
const LABELS_URL = "model/labels.json";
const SIZE = 224;
const MEAN = 0.5;
const STD = 0.5;

// Below this top probability the result is treated as a guess and the user
// confirms from a shortlist instead of trusting the top pick.
export const CONFIDENT = 0.6;
export const SHORTLIST = 5;

let sessionPromise = null;

function loadScript(src) {
  return new Promise((resolve, reject) => {
    if (window.ort) return resolve();
    const s = document.createElement("script");
    s.src = src;
    s.onload = resolve;
    s.onerror = () => reject(new Error("couldn't load the image model runtime"));
    document.head.append(s);
  });
}

function getSession() {
  if (!sessionPromise) {
    sessionPromise = (async () => {
      await loadScript(ORT_URL);
      window.ort.env.wasm.wasmPaths = ORT_WASM_BASE;
      window.ort.env.wasm.numThreads = 1;
      return window.ort.InferenceSession.create(MODEL_URL, { executionProviders: ["wasm"] });
    })();
    sessionPromise.catch(() => { sessionPromise = null; });
  }
  return sessionPromise;
}

let labelsPromise = null;
function getLabels() {
  labelsPromise ??= fetch(LABELS_URL).then((r) => {
    if (!r.ok) throw new Error("couldn't load the car labels");
    return r.json();
  });
  return labelsPromise;
}

// Resize to 224x224 and normalise the way the model was trained.
function toTensor(source) {
  const canvas = document.createElement("canvas");
  canvas.width = SIZE;
  canvas.height = SIZE;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(source, 0, 0, SIZE, SIZE);
  const { data } = ctx.getImageData(0, 0, SIZE, SIZE);
  const plane = SIZE * SIZE;
  const out = new Float32Array(3 * plane);
  for (let i = 0; i < plane; i++) {
    for (let c = 0; c < 3; c++) {
      out[c * plane + i] = (data[i * 4 + c] / 255 - MEAN) / STD;
    }
  }
  return out;
}

function softmax(logits) {
  let max = -Infinity;
  for (const v of logits) if (v > max) max = v;
  const exps = logits.map((v) => Math.exp(v - max));
  const sum = exps.reduce((a, b) => a + b, 0);
  return exps.map((v) => v / sum);
}

// Split "Honda Accord Sedan 2012" into make, model and year. Makes can be
// multi-word ("Land Rover", "Aston Martin"), so the make is matched by prefix.
const MULTI_WORD_MAKES = ["Land Rover", "Aston Martin", "AM General", "Mercedes-Benz", "Rolls-Royce"];
const BODY_RE = /\s+(Sedan|SUV|Convertible|Coupe|Hatchback|Van|Wagon|Minivan|Crew Cab|Quad Cab|Cab|SuperCab)$/;

export function parseLabel(label) {
  const m = label.match(/^(.*) (\d{4})$/);
  const year = m ? Number(m[2]) : null;
  const full = m ? m[1] : label;
  const make = MULTI_WORD_MAKES.find((mk) => full.startsWith(`${mk} `))
    ?? full.split(" ")[0];
  const rest = full.slice(make.length).trim();
  const bodyMatch = rest.match(BODY_RE);
  const model = bodyMatch ? rest.slice(0, bodyMatch.index) : rest;
  const body = bodyMatch ? bodyMatch[1] : "";
  return { label, make, model, body, year };
}

// Returns the top candidates with probabilities, plus whether the top pick
// is confident enough to use without asking.
export async function classifyCar(source) {
  const [session, labels] = await Promise.all([getSession(), getLabels()]);
  const input = new window.ort.Tensor("float32", toTensor(source), [1, 3, SIZE, SIZE]);
  const result = await session.run({ pixel_values: input });
  const probs = softmax(Array.from(result.logits.data));
  // The labels carry model years that stop at 2012, so the year is dropped here
  // and picked from NHTSA's live list instead. Probabilities are summed per
  // make and model.
  const byModel = new Map();
  probs.forEach((p, i) => {
    const { make, model } = parseLabel(labels[i]);
    const key = `${make}|${model}`.toLowerCase();
    const entry = byModel.get(key);
    if (entry) entry.p += p;
    else byModel.set(key, { make, model, p });
  });
  const top = [...byModel.values()].sort((a, b) => b.p - a.p).slice(0, SHORTLIST);
  return { top, confident: top[0].p >= CONFIDENT };
}
