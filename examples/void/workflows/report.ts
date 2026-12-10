import { defineWorkflow } from 'void/workflows';

export default defineWorkflow({
  async run(_event, step) {
    return step.do('compute total', async () => 6 * 7);
  },
});
