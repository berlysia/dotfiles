// Process tests must not send fixture credentials to the real service.
globalThis.fetch = async () => {
  throw new TypeError("offline test fixture");
};
