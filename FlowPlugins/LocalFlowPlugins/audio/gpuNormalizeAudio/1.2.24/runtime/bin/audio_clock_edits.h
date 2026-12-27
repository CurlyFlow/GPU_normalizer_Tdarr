#ifndef AUDIO_CLOCK_EDITS_H
#define AUDIO_CLOCK_EDITS_H
#include "audio_clock_plan.h"
int preserve_clock_windows(int fd, const ClockPlan *plan, int movie_scale, int preservation);
/* Source site of the first (innermost) unsupported-layout refusal, reported with
   ENOTSUP; callers that pass a refusal on keep it. Each source defines
   CLOCK_SOURCE as its bare name: __FILE__ would embed the build path. */
extern const char *clock_refusal_file;
extern int clock_refusal_line;
#define CLOCK_REFUSED(value) (clock_refusal_file ? 0 : (clock_refusal_file = CLOCK_SOURCE, clock_refusal_line = __LINE__), (value))
#endif
