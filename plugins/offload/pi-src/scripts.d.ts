// Bun inlines a `with { type: "text" }` import of a shell script as its contents.
declare module "*.sh" {
  const text: string
  export default text
}
