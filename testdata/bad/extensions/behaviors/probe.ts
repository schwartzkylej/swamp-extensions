import { z } from "npm:zod@4";

export const behavior = {
  type: "@kschwartz/gate-fixture-bad",
  version: "2026.12.31.1",
  globalArguments: z.object({}),
  methods: {
    run: {
      description: "Do nothing",
      arguments: z.object({}),
      execute: () => Promise.resolve({ dataHandles: [] }),
    },
  },
};
