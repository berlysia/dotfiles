// Process tests must never send fixture credentials to the real service.
globalThis.fetch = async () => {
  if (process.env.AI_USAGE_GO_FIXTURE_MODE === "offline")
    throw new TypeError("offline test fixture");
  const at = Date.now();
  return Response.json({
    usage: {
      rolling: {
        status: "ok",
        percent: 0,
        resetsAt: new Date(at + 3_600_000).toISOString(),
      },
      weekly: {
        status: "ok",
        percent: 12,
        resetsAt: new Date(at + 86_400_000).toISOString(),
      },
      monthly: {
        status: "ok",
        percent: 6,
        resetsAt: new Date(at + 20 * 86_400_000).toISOString(),
      },
    },
  });
};
