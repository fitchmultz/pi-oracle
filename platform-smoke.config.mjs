// Platform smoke configuration for pi-oracle.
// Crabbox is used as the local cross-platform release/readiness gate.

const config = {
  packageName: "pi-oracle",
  artifactRoot: ".artifacts/platform-smoke",
  requiredTargets: ["macos", "ubuntu"],
  requiredSuites: ["platform-build", "real-extension"],
  requiredCrabbox: {
    source: "https://github.com/openclaw/crabbox",
    minVersion: "0.26.0",
  },
  ubuntuContainerImage: "pi-oracle-platform-smoke:node26.15.1",
  ubuntuContainerBaseImage:
    "cimg/node:26.15.1@sha256:2c82624604da9cc0fc67ab744e913c72c15a7bd65ad2f1add6fa41ae272781da",

  nodeValidationMajor: 26,
  realSmoke: {
    defaultProvider: "openai",
    defaultModel: "gpt-6-luna",
    /** @type {Record<string, string[]>} */
    authEnvByProvider: {
      openai: ["OPENAI_API_KEY"],
      anthropic: ["ANTHROPIC_API_KEY", "ANTHROPIC_OAUTH_TOKEN"],
      google: ["GEMINI_API_KEY"],
      xai: ["XAI_API_KEY"],
      groq: ["GROQ_API_KEY"],
      deepseek: ["DEEPSEEK_API_KEY"],
      cerebras: ["CEREBRAS_API_KEY"],
      fireworks: ["FIREWORKS_API_KEY"],
      together: ["TOGETHER_API_KEY"],
      ai_gateway: ["AI_GATEWAY_API_KEY"],
      mistral: ["MISTRAL_API_KEY"],
      minimax: ["MINIMAX_API_KEY"],
      "minimax-cn": ["MINIMAX_CN_API_KEY"],
      "ant-ling": ["ANT_LING_API_KEY"],
      nvidia: ["NVIDIA_API_KEY"],
      moonshot: ["MOONSHOT_API_KEY"],
      kimi: ["KIMI_API_KEY"],
      zai: ["ZAI_API_KEY"],
    },
  },
};

/** @typedef {{ path: string, sha256: string }} ReleaseCandidate */
/** @typedef {Partial<Omit<typeof config, "realSmoke">> & { realSmoke?: Partial<typeof config.realSmoke>, releaseCandidate?: ReleaseCandidate }} SmokeOptions */
/** @typedef {SmokeOptions & Pick<typeof config, "artifactRoot">} TargetConfig */

export default config;
