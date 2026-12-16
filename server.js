const backend = process.env.STORAGE_BACKEND || "sqlite";

if (backend === "sqlite") {
  console.warn("Using local SQLite storage. Set STORAGE_BACKEND=supabase to use Supabase.");
  await import("./server-sqlite.js");
} else if (backend === "supabase") {
  await import("./server-supabase.js");
} else {
  throw new Error(`Unsupported STORAGE_BACKEND "${backend}". Choose "sqlite" or "supabase".`);
}
