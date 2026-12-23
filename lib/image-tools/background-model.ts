/**
 * The background-removal model: BiRefNet-lite exported at 512 px (MIT). The
 * 1024 px exports exceed browser memory and GPU limits. Used by the worker and
 * by `scripts/fetch-models.ts`, so it must stay free of imports.
 */
export const BACKGROUND_MODEL = {
  repo: "studioludens/birefnet-lite-512",
  revision: "962e67969ec6acec9c19fab76acee4f5e22e990c",
  file: "onnx/model_fp16.onnx",
  sha256: "eff9216bb2f9d3f023d9c2b7196845a7485739ab1f231593633e4d2344ffc516",
  bytes: 98_484_532,
  /** Under `public/`. The hash in the name allows immutable caching: rename it with the model. */
  path: "/models/birefnet-lite-512-eff9216b.onnx",
  inputSize: 512,
  mean: [0.485, 0.456, 0.406],
  std: [0.229, 0.224, 0.225],
} as const;
