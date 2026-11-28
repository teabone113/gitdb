// Resolves the repository's `.js` import specifiers to their `.ts` sources so a
// child Node process can load `src/` directly with type transformation.
export async function resolve(specifier, context, nextResolve) {
  try {
    return await nextResolve(specifier, context)
  } catch (error) {
    if (
      error?.code === "ERR_MODULE_NOT_FOUND" &&
      specifier.endsWith(".js") &&
      specifier.startsWith(".")
    ) {
      return await nextResolve(`${specifier.slice(0, -3)}.ts`, context)
    }
    throw error
  }
}
