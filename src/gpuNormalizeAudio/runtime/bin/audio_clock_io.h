#ifndef AUDIO_CLOCK_IO_H
#define AUDIO_CLOCK_IO_H
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>
#include "libavformat/avio.h"
#include "libavutil/error.h"
#include "libavutil/mem.h"

typedef struct ClockIO { int fd; int64_t bound; int64_t pos; } ClockIO;

/* While the tiered cache swaps a file, its path is missing or stale for an instant. */
static int clock_moving(int attempt)
{
    const struct timespec delay = { .tv_nsec = 20 * 1000 * 1000 };
    return attempt < 4 && (errno == ENOENT || errno == ESTALE) && !nanosleep(&delay, NULL);
}

static int clock_stat(int fd, struct stat *info)
{
    int result;
    for (int attempt = 0; (result = fstat(fd, info)) && clock_moving(attempt); attempt++);
    return result;
}

/* A regular file with no second name; a moving one shows no name at all for an instant. */
static int clock_open_file(const char *file, struct stat *info)
{
    int fd;
    for (int attempt = 0; (fd = open(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)) < 0 && clock_moving(attempt); attempt++);
    if (fd >= 0 && (clock_stat(fd, info) || !S_ISREG(info->st_mode) || info->st_nlink > 1)) { close(fd); fd = -1; }
    return fd;
}

static int clock_read(void *opaque, uint8_t *buffer, int size)
{
    ClockIO *file = opaque;
    ssize_t count;
    do { count = read(file->fd, buffer, size); } while (count < 0 && errno == EINTR);
    if (count > 0) file->pos += (int64_t)count;
    return count > 0 ? (int)count : count == 0 ? AVERROR_EOF : AVERROR(errno);
}

static int clock_write(void *opaque, const uint8_t *buffer, int size)
{
    ClockIO *file = opaque;
    if (file->pos < 0 || size < 0 || size > file->bound - file->pos) return AVERROR(EFBIG);
    for (int written = 0; written < size;) {
        ssize_t count = write(file->fd, buffer + written, size - written);
        if (count < 0 && errno == EINTR) continue;
        if (count <= 0) {
            file->pos = lseek(file->fd, 0, SEEK_CUR);
            return AVERROR(count < 0 ? errno : EIO);
        }
        written += (int)count;
        file->pos += (int64_t)count;
    }
    return size;
}

static int64_t clock_seek(void *opaque, int64_t offset, int whence)
{
    ClockIO *file = opaque;
    struct stat info;
    if (whence == AVSEEK_SIZE) return clock_stat(file->fd, &info) ? AVERROR(errno) : info.st_size;
    off_t result = lseek(file->fd, offset, whence & ~AVSEEK_FORCE);
    if (result < 0) return AVERROR(errno);
    file->pos = (int64_t)result;
    return result;
}

static void clock_free_io(AVIOContext **context)
{
    if (*context) av_freep(&(*context)->buffer);
    avio_context_free(context);
}

/* Inode, link count and ctime also change when the tiered cache only moves the file. */
static int clock_unchanged(int fd, const struct stat *before)
{
    struct stat after;
    return !clock_stat(fd, &after) && before->st_size == after.st_size && before->st_mode == after.st_mode
        && before->st_mtim.tv_sec == after.st_mtim.tv_sec && before->st_mtim.tv_nsec == after.st_mtim.tv_nsec;
}
#endif
