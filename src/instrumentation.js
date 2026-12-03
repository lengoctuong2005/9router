export async function register() {
  if (
    process.env.NEXT_RUNTIME !== "nodejs" ||
    process.env.NEXT_PHASE === "phase-production-build"
  ) {
    return;
  }
  const { ensureBootCliToken, initializeApp } = await import("@/shared/services/initializeApp");
  await ensureBootCliToken();
  if (process.env.NINEROUTER_ROLE !== "data") {
    await initializeApp();
  }
}
