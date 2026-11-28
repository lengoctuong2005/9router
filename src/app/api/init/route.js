import "@/shared/services/bootstrap";

export async function GET() {
  return new Response("Initialized", { status: 200 });
}
