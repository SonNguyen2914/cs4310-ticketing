/* race_window.h - optional, clearly-marked demo aid.
 *
 * The oversell race in broken/oversell happens on its own under load, but
 * only a few times per ten thousand rounds because the gap between "check"
 * and "write" is a few nanoseconds. Building with -DRACE_WINDOW_US=N
 * (`make window`) sleeps N microseconds at the same point in every variant,
 * standing in for real work a server might do there (pricing, writing a hold
 * record). The default build has RACE_WINDOW_US = 0 and no delay at all.
 *
 * Where the delay goes:
 *   broken  between the FREE check and the write
 *   mutex   inside the lock, between the check and the write
 *   cas     between a plain "is it free?" load and the CAS
 */
#ifndef RACE_WINDOW_H
#define RACE_WINDOW_H

#include <time.h>

#ifndef RACE_WINDOW_US
#define RACE_WINDOW_US 0
#endif

static inline void race_window(void)
{
#if RACE_WINDOW_US > 0
    struct timespec ts = { 0, RACE_WINDOW_US * 1000L };
    nanosleep(&ts, NULL);
#endif
}

#endif
