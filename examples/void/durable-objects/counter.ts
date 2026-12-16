import { defineDurableState } from 'void/durable';

export default defineDurableState({
  initialState: { count: 0, lastJob: 0 },
  methods: {
    increment(ctx) {
      return ++ctx.state.count;
    },
    claimJob(ctx, minute: number) {
      if (ctx.state.lastJob >= minute) {
        return false;
      }
      ctx.state.lastJob = minute;
      return true;
    },
  },
});
