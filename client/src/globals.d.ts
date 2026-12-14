declare module "*.css";
declare module "*.woff2";
declare module "*.webp" {
  const url: string;
  export default url;
}
// three.js is lazy-loaded as a same-origin asset script (see roulette3d.tsx);
// the import resolves to the emitted asset URL, not the module itself.
declare module "*.txt" {
  const url: string;
  export default url;
}
