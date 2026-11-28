// tsconfig does not enable resolveJsonModule; type JSON fixtures loosely.
declare module "*.json" {
  const value: unknown;
  export default value;
}
