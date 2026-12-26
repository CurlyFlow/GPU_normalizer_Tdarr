/* Keep admitted skip counts and rational presentation endpoints in MOV edits.
 * No packet/sample bytes or timestamps are changed here. */
#define _POSIX_C_SOURCE 200809L
#include <errno.h>
#include <limits.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>
#define CLOCK_SOURCE "audio_clock_edits.c"
#include "audio_clock_edits.h"

const char *clock_refusal_file;
int clock_refusal_line;

typedef struct Box { int64_t start, end; } Box;

static int bytes(int fd, int64_t at, uint8_t *data, unsigned count, int write)
{
    for (unsigned done = 0; done < count;) {
        ssize_t result = write ? pwrite(fd, data + done, count - done, at + done)
            : pread(fd, data + done, count - done, at + done);
        if (result < 0 && errno == EINTR) continue;
        if (result <= 0) return CLOCK_REFUSED(-1);
        done += (unsigned)result;
    }
    return 0;
}

static int integer(int fd, Box box, int64_t at, unsigned width, int64_t *value, int write)
{
    uint8_t data[8];
    if (at < box.start || at > box.end - width || (width != 4 && width != 8)) return CLOCK_REFUSED(-1);
    if (write) {
        if (*value < 0 || (width == 4 && *value > UINT32_MAX)) return CLOCK_REFUSED(-1);
        uint64_t n = (uint64_t)*value;
        for (unsigned i = width; i; i--) { data[i - 1] = n & 255; n >>= 8; }
    }
    if (bytes(fd, at, data, width, write)) return CLOCK_REFUSED(-1);
    if (!write) {
        uint64_t n = 0;
        for (unsigned i = 0; i < width; i++) n = n * 256 + data[i];
        if (n > INT64_MAX) return CLOCK_REFUSED(-1);
        *value = (int64_t)n;
    }
    return 0;
}

static int next_box(int fd, Box parent, int64_t *at, char type[4], Box *result)
{
    if (*at == parent.end) return 0;
    uint8_t header[8];
    int64_t size, width = 8;
    if (*at < parent.start || *at > parent.end - 8 || bytes(fd, *at, header, 8, 0)
        || integer(fd, parent, *at, 4, &size, 0)) return CLOCK_REFUSED(-1);
    memcpy(type, header + 4, 4);
    if (size == 1) { width = 16; if (integer(fd, parent, *at + 8, 8, &size, 0)) return CLOCK_REFUSED(-1); }
    else if (!size) size = parent.end - *at;
    if (size < width || size > parent.end - *at) return CLOCK_REFUSED(-1);
    *result = (Box){ *at + width, *at + size }; *at += size;
    return 1;
}

static int one_box(int fd, Box parent, const char *name, Box *result)
{
    int found = 0, status;
    int64_t at = parent.start;
    char type[4]; Box current;
    unsigned count = 0;
    while ((status = next_box(fd, parent, &at, type, &current)) > 0) {
        if (++count > 1000000) return CLOCK_REFUSED(-1);
        if (!memcmp(type, name, 4)) { if (found++) return CLOCK_REFUSED(-1); *result = current; }
    }
    return status < 0 || found != 1 ? -1 : 0;
}

static int patch_edit(int fd, Box track, const ClockTrack *clock, int scale)
{
    Box edts, edit;
    if (one_box(fd, track, "edts", &edts) || one_box(fd, edts, "elst", &edit)) return CLOCK_REFUSED(-1);
    /* movenc presents pts - priming as an empty edit when positive; otherwise
       its single edit skips into the priming and rewrite_movie inserted an empty
       row. Both become an empty edit of pts and media time = priming. */
    int64_t pts = clock->segments[0].pts, lead = pts > clock->priming ? pts - clock->priming : 0;
    int64_t full, count, delay, media, duration, rate;
    if (integer(fd, edit, edit.start, 4, &full, 0) || (full != 0 && full != 0x01000000)
        || integer(fd, edit, edit.start + 4, 4, &count, 0) || count != 2) return CLOCK_REFUSED(-1);
    unsigned width = full ? 8 : 4, row = 2 * width + 4;
    int64_t first = edit.start + 8, second = first + row;
    if (second + row != edit.end || integer(fd, edit, first, width, &delay, 0)
        || integer(fd, edit, second, width, &duration, 0)
        || integer(fd, edit, second + width, width, &media, 0) || media != clock->priming - (pts - lead)
        || integer(fd, edit, first + 2 * width, 4, &rate, 0) || rate != 65536
        || integer(fd, edit, second + 2 * width, 4, &rate, 0) || rate != 65536) return CLOCK_REFUSED(-1);
    uint8_t empty[8];
    if (bytes(fd, first + width, empty, width, 0)) return CLOCK_REFUSED(-1);
    for (unsigned i = 0; i < width; i++) if (empty[i] != 255) return CLOCK_REFUSED(-1);
    __int128 expected = (__int128)lead * scale, target = (__int128)pts * scale;
    if (expected % clock->rate || target % clock->rate || expected / clock->rate != delay) return CLOCK_REFUSED(-1);
    int64_t shift = (int64_t)(target / clock->rate) - delay;
    if (duration && duration <= shift) return CLOCK_REFUSED(-1);
    delay += shift; media = clock->priming;
    if (duration) duration -= shift;
    return integer(fd, edit, first, width, &delay, 1)
        || integer(fd, edit, second, width, &duration, 1)
        || integer(fd, edit, second + width, width, &media, 1) ? -1 : 0;
}

static int header_duration(int fd, Box header, int track, int64_t *at, unsigned *width)
{
    int64_t full;
    if (integer(fd, header, header.start, 4, &full, 0) || (full >> 24) > 1) return CLOCK_REFUSED(-1);
    *width = (full >> 24) ? 8 : 4;
    *at = header.start + (track ? (*width == 8 ? 28 : 20) : (*width == 8 ? 24 : 16));
    return 0;
}

static __int128 window_endpoint(const ClockTrack *clock, int scale, int preservation)
{
    const ClockSegment *tail = &clock->segments[preservation ? 0 : clock->count - 1];
    __int128 shift = (__int128)tail->pts - (preservation ? 0 : tail->sample) - clock->input_start;
    if (scale % clock->end_den || scale % clock->rate) return CLOCK_REFUSED(-1);
    return (__int128)clock->end_num * (scale / clock->end_den) + shift * (scale / clock->rate);
}

static int patch_window(int fd, Box track, Box header, const ClockTrack *clock, int scale, int preservation)
{
    Box edts, edit;
    int64_t full, count, delay = 0, media, rate;
    if (one_box(fd, track, "edts", &edts) || one_box(fd, edts, "elst", &edit)
        || integer(fd, edit, edit.start, 4, &full, 0) || (full != 0 && full != 0x01000000)
        || integer(fd, edit, edit.start + 4, 4, &count, 0) || count < 1 || count > 2) return CLOCK_REFUSED(-1);
    unsigned width = full ? 8 : 4, row = 2 * width + 4;
    int64_t first = edit.start + 8, last = first + (count - 1) * row;
    if (last + row != edit.end || integer(fd, edit, last + width, width, &media, 0)
        || media != clock->priming || integer(fd, edit, last + 2 * width, 4, &rate, 0) || rate != 65536) return CLOCK_REFUSED(-1);
    if (count == 2) {
        uint8_t empty[8];
        if (integer(fd, edit, first, width, &delay, 0) || !delay
            || bytes(fd, first + width, empty, width, 0)
            || integer(fd, edit, first + 2 * width, 4, &rate, 0) || rate != 65536) return CLOCK_REFUSED(-1);
        for (unsigned i = 0; i < width; i++) if (empty[i] != 255) return CLOCK_REFUSED(-1);
    }
    __int128 endpoint = window_endpoint(clock, scale, preservation);
    if (endpoint <= delay || endpoint > INT64_MAX) return CLOCK_REFUSED(-1);
    int64_t duration = (int64_t)endpoint - delay, at; unsigned header_width;
    if (integer(fd, edit, last, width, &duration, 1) || header_duration(fd, header, 1, &at, &header_width)) return CLOCK_REFUSED(-1);
    duration = (int64_t)endpoint;
    return integer(fd, header, at, header_width, &duration, 1);
}

/* Fragmented movenc writes moov before any duration is known, so mvhd, tkhd and
   elst stay version 0. A long movie at an exact fine movie timescale needs 64-bit
   endpoints: rewrite those three boxes as version 1 and move later fragments.
   Tracks whose source delay is shorter than the priming get the empty leading
   edit row patch_edit fills, the same way. */
enum { WIDE_MOOV_LIMIT = 64 << 20, WIDE_COPY = 8 << 20 };

static uint64_t get(const uint8_t *data, unsigned width)
{
    uint64_t value = 0;
    for (unsigned i = 0; i < width; i++) value = value << 8 | data[i];
    return value;
}

static void put(uint8_t *data, unsigned width, uint64_t value)
{
    for (unsigned i = width; i; i--) { data[i - 1] = value & 255; value >>= 8; }
}

typedef struct MovieEdit { int wide; unsigned count; int64_t ids[CLOCK_TRACKS], track; } MovieEdit;

static int64_t track_id(const uint8_t *in, int64_t length)
{
    for (int64_t at = 0; length - at >= 8;) {
        int64_t size = (int64_t)get(in + at, 4);
        if (size < 8 || size > length - at) return -1;
        if (!memcmp(in + at + 4, "tkhd", 4) && size >= 32) return (int64_t)get(in + at + (in[at + 8] ? 28 : 20), 4);
        at += size;
    }
    return -1;
}

static int delayed(const MovieEdit *edit)
{
    for (unsigned i = 0; i < edit->count; i++) if (edit->ids[i] == edit->track) return 1;
    return 0;
}

static int64_t rewrite_boxes(const uint8_t *in, int64_t length, uint8_t *out, int64_t capacity, MovieEdit *edit)
{
    int64_t done = 0;
    for (int64_t at = 0; at < length;) {
        if (length - at < 8) return CLOCK_REFUSED(-1);
        int64_t size = (int64_t)get(in + at, 4);
        const uint8_t *type = in + at + 4, *body = in + at + 8;
        if (size < 8 || size > length - at || capacity - done < 8) return CLOCK_REFUSED(-1);
        int64_t count = size - 8, written;
        uint8_t *target = out + done + 8;
        memcpy(out + done + 4, type, 4);
        if (!memcmp(type, "moov", 4) || !memcmp(type, "trak", 4) || !memcmp(type, "edts", 4)) {
            if (!memcmp(type, "trak", 4)) edit->track = track_id(body, count);
            if ((written = rewrite_boxes(body, count, target, capacity - done - 8, edit)) < 0) return CLOCK_REFUSED(-1);
        } else if (edit->wide && (!memcmp(type, "mvhd", 4) || !memcmp(type, "tkhd", 4)) && count >= 4 && body[0] == 0) {
            /* mvhd: creation, modification, timescale, duration; tkhd: creation,
               modification, track ID, reserved, duration. Times widen to 64 bits. */
            int movie = !memcmp(type, "mvhd", 4);
            int64_t fixed = movie ? 20 : 24, rest = count - fixed;
            if (rest < 0 || (written = count + 12) > capacity - done - 8) return CLOCK_REFUSED(-1);
            target[0] = 1; memcpy(target + 1, body + 1, 3);
            put(target + 4, 8, get(body + 4, 4)); put(target + 12, 8, get(body + 8, 4));
            memcpy(target + 20, body + 12, movie ? 4 : 8);
            put(target + (movie ? 24 : 28), 8, get(body + (movie ? 16 : 20), 4));
            memcpy(target + fixed + 12, body + fixed, (size_t)rest);
        } else if (!memcmp(type, "elst", 4) && count >= 8
                   && ((edit->wide && body[0] == 0) || (delayed(edit) && get(body + 4, 4) == 1))) {
            unsigned from = body[0] ? 8 : 4, to = edit->wide || body[0] ? 8 : 4;
            int64_t entries = (int64_t)get(body + 4, 4), added = delayed(edit) && entries == 1;
            if (body[0] > 1 || entries > (count - 8) / (2 * from + 4) || count != 8 + entries * (2 * from + 4)
                || (written = 8 + (entries + added) * (2 * to + 4)) > capacity - done - 8) return CLOCK_REFUSED(-1);
            memcpy(target, body, 8); target[0] = to == 8; put(target + 4, 4, (uint64_t)(entries + added));
            uint8_t *row = target + 8;
            if (added) { put(row, to, 0); put(row + to, to, UINT64_MAX); put(row + 2 * to, 4, 65536); row += 2 * to + 4; }
            for (int64_t i = 0; i < entries; i++, row += 2 * to + 4) {
                const uint8_t *old = body + 8 + i * (2 * from + 4);
                uint64_t media = get(old + from, from);
                put(row, to, get(old, from));
                put(row + to, to, from == 4 ? (uint64_t)(int64_t)(int32_t)(uint32_t)media : media);
                memcpy(row + 2 * to, old + 2 * from, 4);
            }
        } else {
            if ((written = count) > capacity - done - 8) return CLOCK_REFUSED(-1);
            memcpy(target, body, (size_t)count);
        }
        if (written + 8 > UINT32_MAX) return CLOCK_REFUSED(-1);
        put(out + done, 4, (uint64_t)(written + 8));
        done += written + 8; at += size;
    }
    return done;
}

static int fragment_offsets(int fd, int64_t end, int64_t delta)
{
    /* default_base_moof keeps trun offsets moof-relative; only tfra stores
       absolute moof positions. An explicit tfhd base offset refuses. */
    int64_t at = 0, fragments = 0, indexes = 0;
    char type[4]; Box box;
    int status;
    while ((status = next_box(fd, (Box){ 0, end }, &at, type, &box)) > 0) {
        if (!memcmp(type, "moof", 4)) {
            int64_t inner = box.start; char kind[4]; Box child;
            fragments++;
            while ((status = next_box(fd, box, &inner, kind, &child)) > 0) {
                Box header; int64_t flags;
                if (memcmp(kind, "traf", 4)) continue;
                if (one_box(fd, child, "tfhd", &header) || integer(fd, header, header.start, 4, &flags, 0)
                    || (flags & 1)) return CLOCK_REFUSED(-1);
            }
            if (status < 0) return CLOCK_REFUSED(-1);
        } else if (!memcmp(type, "mfra", 4)) {
            int64_t inner = box.start; char kind[4]; Box child;
            while ((status = next_box(fd, box, &inner, kind, &child)) > 0) {
                int64_t full, fields, entries;
                if (memcmp(kind, "tfra", 4)) continue;
                if (integer(fd, child, child.start, 4, &full, 0) || (full >> 24) > 1
                    || integer(fd, child, child.start + 8, 4, &fields, 0)
                    || integer(fd, child, child.start + 12, 4, &entries, 0)) return CLOCK_REFUSED(-1);
                unsigned width = (full >> 24) ? 8 : 4;
                int64_t row = 2 * width + ((fields >> 4 & 3) + 1) + ((fields >> 2 & 3) + 1) + ((fields & 3) + 1);
                if (entries > (child.end - child.start - 16) / row || child.start + 16 + entries * row != child.end) return CLOCK_REFUSED(-1);
                for (int64_t i = 0; i < entries; i++) {
                    int64_t position = child.start + 16 + i * row + width, offset;
                    if (integer(fd, child, position, width, &offset, 0) || offset > INT64_MAX - delta) return CLOCK_REFUSED(-1);
                    offset += delta;
                    if (integer(fd, child, position, width, &offset, 1)) return CLOCK_REFUSED(-1);
                }
                indexes++;
            }
            if (status < 0) return CLOCK_REFUSED(-1);
        }
    }
    return status < 0 || !fragments || !indexes ? -1 : 0;
}

static int rewrite_movie(int fd, MovieEdit *edit)
{
    struct stat info;
    if (fstat(fd, &info)) return CLOCK_REFUSED(-1);
    int64_t at = 0, start = -1, end = 0, length = info.st_size;
    char type[4]; Box box;
    int status;
    while ((status = next_box(fd, (Box){ 0, length }, &at, type, &box)) > 0) {
        if (memcmp(type, "moov", 4)) continue;
        if (start >= 0 || box.start - 8 < 0) return CLOCK_REFUSED(-1);
        start = box.start - 8; end = at;
    }
    if (status < 0 || start < 0 || end - start > WIDE_MOOV_LIMIT) return CLOCK_REFUSED(-1);
    int64_t capacity = 2 * (end - start) + CLOCK_TRACKS * 20;
    uint8_t *movie = malloc((size_t)(end - start)), *wide = malloc((size_t)capacity);
    uint8_t *copy = malloc(WIDE_COPY);
    int result = -1;
    int64_t widened;
    if (!movie || !wide || !copy || bytes(fd, start, movie, (unsigned)(end - start), 0)
        || get(movie, 4) != (uint64_t)(end - start)
        || (widened = rewrite_boxes(movie, end - start, wide, capacity, edit)) < end - start) goto done;
    int64_t delta = widened - (end - start);
    if (!delta) { result = 0; goto done; }
    if (length > INT64_MAX - delta || ftruncate(fd, length + delta)) goto done;
    for (int64_t tail = length; tail > end;) {
        int64_t count = tail - end < WIDE_COPY ? tail - end : WIDE_COPY;
        tail -= count;
        if (bytes(fd, tail, copy, (unsigned)count, 0) || bytes(fd, tail + delta, copy, (unsigned)count, 1)) goto done;
    }
    if (bytes(fd, start, wide, (unsigned)widened, 1)) goto done;
    /* A trailing moov has no later absolute positions to move. */
    result = end == length ? 0 : fragment_offsets(fd, length + delta, delta);
done:
    free(movie); free(wide); free(copy);
    return result;
}

int preserve_clock_windows(int fd, const ClockPlan *plan, int movie_scale, int preservation)
{
    clock_refusal_file = NULL; /* report only this call's refusal */
    struct stat info;
    Box movie;
    MovieEdit edit = { 0 };
    for (unsigned i = 0; i < plan->count; i++) {
        const ClockTrack *clock = &plan->tracks[i];
        __int128 endpoint = window_endpoint(clock, movie_scale, preservation);
        if (endpoint < 0 || endpoint > INT64_MAX) return CLOCK_REFUSED(-1);
        if (endpoint > UINT32_MAX) edit.wide = 1;
        if (clock->priming && clock->segments[0].pts > 0 && clock->segments[0].pts <= clock->priming)
            edit.ids[edit.count++] = clock->stream + 1;
    }
    if ((edit.wide || edit.count) && rewrite_movie(fd, &edit)) return CLOCK_REFUSED(-1);
    if (fstat(fd, &info) || one_box(fd, (Box){ 0, info.st_size }, "moov", &movie)) return CLOCK_REFUSED(-1);
    uint8_t matched[CLOCK_TRACKS] = { 0 };
    unsigned total = 0, boxes = 0;
    int64_t at = movie.start, maximum = 0;
    char type[4]; Box track;
    int status;
    while ((status = next_box(fd, movie, &at, type, &track)) > 0) {
        if (++boxes > 1000000) return CLOCK_REFUSED(-1);
        if (memcmp(type, "trak", 4)) continue;
        Box header; int64_t full, id;
        if (one_box(fd, track, "tkhd", &header) || integer(fd, header, header.start, 4, &full, 0)
            || (full >> 24) > 1 || integer(fd, header, header.start + ((full >> 24) ? 20 : 12), 4, &id, 0)) return CLOCK_REFUSED(-1);
        for (unsigned i = 0; i < plan->count; i++) {
            const ClockTrack *clock = &plan->tracks[i];
            if (id != clock->stream + 1) continue;
            if (matched[i]++) return CLOCK_REFUSED(-1);
            if ((clock->priming && clock->segments[0].pts > 0
                 && patch_edit(fd, track, clock, movie_scale))
                || patch_window(fd, track, header, clock, movie_scale, preservation)) return CLOCK_REFUSED(-1);
            total++;
        }
        int64_t duration_at, duration; unsigned width;
        if (header_duration(fd, header, 1, &duration_at, &width)
            || integer(fd, header, duration_at, width, &duration, 0)) return CLOCK_REFUSED(-1);
        if (duration > maximum) maximum = duration;
    }
    if (status < 0 || total != plan->count) return CLOCK_REFUSED(-1);
    Box header; int64_t duration_at, duration; unsigned width;
    if (one_box(fd, movie, "mvhd", &header) || header_duration(fd, header, 0, &duration_at, &width)
        || integer(fd, header, duration_at, width, &duration, 0)) return CLOCK_REFUSED(-1);
    /* Fragmented movies retain their unknown overall duration; finite tracks
       still carry the exact admitted edit endpoint. */
    return duration ? integer(fd, header, duration_at, width, &maximum, 1) : 0;
}
