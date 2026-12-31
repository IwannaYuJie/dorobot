import type { ProviderInstance, TurnStartResult } from "../contracts.ts";
import type { createTurnExecutions, TurnExecution, TurnTask } from "./execution.ts";

type Executions = ReturnType<typeof createTurnExecutions>;

export function prepareTurn(task: TurnTask, select: () => ProviderInstance) {
  return {
    async dispatch(
      engines: Executions,
      send: (engine: ProviderInstance, execution: TurnExecution) => Promise<TurnStartResult>,
    ) {
      const binding = engines.bind(task, select());
      const { execution } = binding;
      try {
        const result = await engines.run(execution, () => send(binding.engine, execution));
        return { turnId: engines.identify(binding, result.turnId), execution };
      } catch (error) {
        engines.settle(execution);
        throw error;
      }
    },
  };
}
