-- Match the singleton projection in task_counts. Without expression stats a
-- tracker containing most groups can look as selective as a rare tracker.
-- Leave aggregation strategy to the planner and refresh after bulk import.
create statistics if not exists public.task_count_tracker
  on (case when cardinality(trackers)=1 then trackers[1] end)
  from public.task_count_delta;
analyze public.task_count_delta;
