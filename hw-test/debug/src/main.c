#include <stdio.h>
#include <stdint.h>
#include <stdlib.h>
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

/* Set to 1 from the debugger or OpenOCD (mww) to trigger a panic. */
volatile uint32_t g_trigger_panic;
volatile uint32_t g_sink;

static uint32_t __attribute__((noinline)) leaf_mix(uint32_t x)
{
    return (x * 2654435761u) ^ (x >> 7);
}

static uint32_t __attribute__((noinline)) branchy(uint32_t n)
{
    uint32_t acc = 0;
    for (uint32_t i = 0; i < n; i++) {
        if (i & 1) {
            acc += leaf_mix(i);
        } else if (i % 3 == 0) {
            acc ^= leaf_mix(acc + i);
        } else {
            acc -= i;
        }
    }
    return acc;
}

static void __attribute__((noinline)) do_panic(void)
{
    printf("panic requested\n");
    abort();
}

static void worker(void *arg)
{
    uint32_t round = 0;
    for (;;) {
        g_sink += branchy(64 + (round++ & 31));
        if (g_trigger_panic) {
            do_panic();
        }
        if ((round & 255) == 0) {
            vTaskDelay(1);
        }
    }
}

void app_main(void)
{
    printf("debug test firmware ready, g_trigger_panic=%p\n", (void *)&g_trigger_panic);
    xTaskCreate(worker, "worker", 4096, NULL, 5, NULL);
}
