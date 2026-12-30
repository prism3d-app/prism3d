export const registration = {
  publicKey: {
    challenge: "AAEC",
    rp: { id: "localhost", name: "Prism3D" },
    user: { id: "CQ", name: "Ada", displayName: "Ada" },
    pubKeyCredParams: [{ type: "public-key", alg: -7 }],
  },
};
const buffer = (...values: number[]) => new Uint8Array(values).buffer;
export const attestation = {
  id: "AQI",
  rawId: buffer(1, 2),
  type: "public-key",
  response: { attestationObject: buffer(7), clientDataJSON: buffer(8), getTransports: () => ["internal"] },
  getClientExtensionResults: () => ({}),
};

// Happy DOM has no WebAuthn constructor or secure-context flag; its credentials getter returns null.
export function passkeyBrowser(create: (options: CredentialCreationOptions) => Promise<unknown> = async () => null) {
  Object.defineProperties(window, {
    isSecureContext: { configurable: true, value: true },
    PublicKeyCredential: { configurable: true, value: class {} },
  });
  Object.defineProperty(navigator, "credentials", { configurable: true, value: { create } });
}

export function resetPasskeyBrowser() {
  Reflect.deleteProperty(window, "isSecureContext");
  Reflect.deleteProperty(window, "PublicKeyCredential");
  Reflect.deleteProperty(navigator, "credentials");
}
