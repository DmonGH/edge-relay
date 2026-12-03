// WebAssembly entry points for the Harness Pro "Pod" screen (MIT, Autonomous, Inc.).
// The page feeds it sessions and touches; it draws the 720 x 720 face into an RGBA buffer.
#include <stdbool.h>
#include <stdint.h>
#include <string.h>

#include "app/pod_glue.h"
#include "pod/home/ph.h"
#include "pod/pod_pet.h"
#include "pro_canvas.h"
#include "theme.h"

#define EXPORT(name) __attribute__((export_name(#name))) name
enum { W = 720, H = 720, ARGS = 6, ARG_BYTES = 4096, ROWS_MAX = POD_AGENTS_MAX };

static pod_ui_t U;
static ht_scene_t S;
static uint16_t px565[W * H];
static uint32_t rgba[W * H];
static char args[ARGS][ARG_BYTES];
static bool force = true;

static struct { char id[ID_MAX], name[CABLE_NAME_MAX], machine[CABLE_NAME_MAX]; } rows[ROWS_MAX];
static int row_n;
static cable_swarm_members_t members;

static uint32_t seed = 0x9e3779b9u;
static uint32_t rnd(void) { seed ^= seed << 13; seed ^= seed >> 17; seed ^= seed << 5; return seed; }

char *EXPORT(pw_arg)(int i) { return i >= 0 && i < ARGS ? args[i] : args[0]; }
int EXPORT(pw_arg_bytes)(void) { return ARG_BYTES; }
uint32_t *EXPORT(pw_pixels)(void) { return rgba; }

void EXPORT(pw_init)(uint32_t random_seed)
{
    if (random_seed) seed = random_seed;
    pod_model_random(rnd);
    pod_ui_init(&U);
    force = true;
}

static int fx(pod_out_t o) { return (int)o.fx; }

void EXPORT(pw_link)(int up) { pod_ui_link(&U, up != 0); force = true; }

// The roster: begin, one row per session (id, name, machine in args 0..2), end. Every session is a Claude Code
// agent in one tab. Voice is withheld: there is no recorder behind this screen.
void EXPORT(pw_roster_begin)(void) { row_n = 0; }
void EXPORT(pw_roster_row)(void)
{
    if (row_n >= ROWS_MAX || !args[0][0] || strlen(args[0]) >= ID_MAX) return;
    pod_copy_str(rows[row_n].id, sizeof rows[row_n].id, args[0]);
    pod_copy_str(rows[row_n].name, sizeof rows[row_n].name, args[1]);
    pod_copy_str(rows[row_n].machine, sizeof rows[row_n].machine, args[2]);
    row_n++;
}
void EXPORT(pw_roster_end)(void)
{
    static pod_roster_row_t r[ROWS_MAX];
    static cable_swarm_t tab;
    memset(&members, 0, sizeof members);
    for (int i = 0; i < row_n; i++) {
        r[i] = (pod_roster_row_t){rows[i].id, rows[i].name, "claude", rows[i].machine, "", POD_CAP_V};
        if (i < SWARM_MEMBERS_MAX) {
            pod_copy_str(members.id[0][i], ID_MAX, rows[i].id);
            cable_swarm_member_meta_t *mm = &members.meta[0][i];
            pod_copy_str(mm->name, sizeof mm->name, rows[i].name);
            pod_copy_str(mm->engine, sizeof mm->engine, "claude");
            pod_copy_str(mm->machine, sizeof mm->machine, rows[i].machine);
            mm->has = true; mm->online = true;
        }
    }
    members.count[0] = (uint8_t)(row_n < SWARM_MEMBERS_MAX ? row_n : SWARM_MEMBERS_MAX);
    pod_ui_roster(&U, r, row_n);
    memset(&tab, 0, sizeof tab);
    pod_copy_str(tab.id, sizeof tab.id, "claude-code");
    pod_copy_str(tab.name, sizeof tab.name, args[3][0] ? args[3] : "Claude Code");
    tab.agents = tab.panes = row_n;
    pod_ui_swarms(&U, &tab, row_n ? 1 : 0, &members, "claude-code", NULL, 0);
    force = true;
}

// args[0] id, args[1] kind (started | activity | verb | step | done | error), args[2] text
void EXPORT(pw_turn)(int elapsed_s, uint32_t now) { pod_ui_turn(&U, args[0], args[1], args[2][0] ? args[2] : NULL, elapsed_s, now); }
void EXPORT(pw_question)(void) { pod_ui_question(&U, args[0], args[1]); }
void EXPORT(pw_question_close)(void) { pod_ui_question_close(&U, args[0]); }
void EXPORT(pw_recap)(int restore) { pod_ui_recap(&U, args[0], args[1], restore != 0); }
// tier: 0 alert (toast), 1 list, 2 silent. question: the entry is a question's.
int EXPORT(pw_notify)(int tier, int question, uint32_t now)
{
    return pod_ui_notify_text(&U, args[0], (pod_tier_t)tier, args[1][0] ? args[1] : NULL, question != 0, true, now);
}
void EXPORT(pw_notice)(uint32_t now) { pod_ui_notice(&U, args[0], now); }

int EXPORT(pw_touch)(int down, int x, int y, uint32_t now)
{
    bool changed = false;
    pod_out_t o = pod_ui_touch(&U, down != 0, x, y, now, &changed);
    if (changed) force = true;
    if (o.fx == POD_FX_VOICE_BEGIN || o.fx == POD_FX_VOICE_END || o.fx == POD_FX_VOICE_ABORT) pod_ui_talk_over(&U);
    return fx(o);
}
void EXPORT(pw_touch_cancel)(void) { pod_ui_touch_cancel(&U); force = true; }

// Voice, driven by the page: 1 shows the listening scene, 2 the sending scene, 0 goes back to the room.
unsigned pod_listen_level = HT_PET_SCENE_LEVELS - 1;
void EXPORT(pw_talk)(int mode, uint32_t now)
{
    if (!mode) pod_ui_talk_over(&U);
    else {
        if (!pod_ui_talking(&U)) pod_nav_act(&U.nav, &U.model, POD_A_TALK, 0, now);
        if (mode == 2 && pod_ui_talking(&U) && !U.nav.sending) pod_nav_act(&U.nav, &U.model, POD_A_TALK, 0, now);
    }
    force = true;
}
// How loud the voice is, 0 (quiet) to 4: the listening scene's level.
void EXPORT(pw_level)(int level) { pod_listen_level = level < 0 ? 0 : level >= HT_PET_SCENE_LEVELS ? HT_PET_SCENE_LEVELS - 1 : (unsigned)level; }

// One of the character's scenes (pod_scene_t) played alone in the room, or -1 for the screen's own choice.
// Home uses it to stay awake for a while: the device only ever shows a resting agent asleep.
static int play = -1;
static uint32_t play_started;
void EXPORT(pw_play)(int scene, uint32_t now) { play = scene; play_started = now; force = true; }
static void render_play(uint32_t now)
{
    enum { CX = 360, FOOT = 506, SIDE = 260 };   // where the voice screen stands the character
    S.background = ht_rgb(PH_ROOM_BG);
    ph_room_floor(&S, CX, FOOT, 420);
    const int h = pod_pet_ink_h("claude", (pod_scene_t)play, SIDE, 16);
    if (h) pod_pet_draw(&S, CX - SIDE / 2, FOOT - h / 2 - SIDE / 2, SIDE, "claude", (pod_scene_t)play, now, play_started, 16);
}

// The agent whose room is on screen ("" on Home and the Inbox), copied to args[0]. Returns its state (pod_state_t) or -1.
int EXPORT(pw_open_agent)(void)
{
    args[0][0] = 0;
    if (!U.nav.depth) return -1;
    const pod_frame_t *t = &U.nav.stack[U.nav.depth - 1];
    if ((t->view != POD_V_AGENT && t->view != POD_V_RECAP && t->view != POD_V_TALK) || !t->agent[0]) return -1;
    pod_copy_str(args[0], ARG_BYTES, t->agent);
    const pod_agent_t *a = pod_model_find(&U.model, t->agent);
    return a ? (int)pod_model_eff(&U.model, a) : -1;
}
// What is on screen: the view (pod_view_t) in the low byte, the depth of the stack above it.
int EXPORT(pw_view)(void) { return U.nav.depth ? (int)U.nav.stack[U.nav.depth - 1].view | (U.nav.depth << 8) : -1; }
// Step back one screen, as the device's back gesture does.
void EXPORT(pw_back)(uint32_t now) { pod_nav_act(&U.nav, &U.model, POD_A_BACK, 0, now); force = true; }
// Open an agent's room from anywhere (as the desktop's focus does), ignoring the quiet period after a touch.
void EXPORT(pw_follow)(uint32_t now) { U.touched = false; pod_ui_focus(&U, args[0], now); force = true; }

uint32_t EXPORT(pw_wake)(uint32_t now) { return pod_ui_wake_ms(&U, now); }

static void to_pixels(void)
{
    ht_rect_t all = {0, 0, W, H};
    ht_raster(&S, all, px565);
    for (int i = 0; i < W * H; i++) {
        unsigned v = px565[i];
        unsigned r = (v >> 11) * 255 / 31, g = ((v >> 5) & 63) * 255 / 63, b = (v & 31) * 255 / 31;
        rgba[i] = 0xff000000u | (b << 16) | (g << 8) | r;
    }
}

// Draw if anything changed, or regardless when `always` is set (the page asks for every display frame while
// something on the face is moving). Returns 1 when the pixel buffer was updated.
int EXPORT(pw_frame)(uint32_t now, int always)
{
    bool tick = pod_ui_clock_tick(&U, now);
    bool changed = pod_ui_take_changed(&U);
    if (!tick && !changed && !force && !always) return 0;
    force = false;
    ht_scene_clear(&S, ht_rgb(HT_THEME_CANVAS));
    if (play >= 0 && !pod_ui_talking(&U)) render_play(now);
    else pod_ui_render(&U, &S, now);
    to_pixels();
    return 1;
}

// One pose of a scene by itself on the room's colour, with no floor: the page builds its own, livelier
// idle from the character's art (it cuts the character out by that colour). `clock` picks the pose.
void EXPORT(pw_sprite)(int scene, uint32_t clock)
{
    enum { CX = 360, FOOT = 506, SIDE = 260 };
    ht_scene_clear(&S, ht_rgb(PH_ROOM_BG));
    S.background = ht_rgb(PH_ROOM_BG);
    const int h = pod_pet_ink_h("claude", (pod_scene_t)scene, SIDE, 16);
    if (h) pod_pet_draw(&S, CX - SIDE / 2, FOOT - h / 2 - SIDE / 2, SIDE, "claude", (pod_scene_t)scene, clock, 0, 16);
    to_pixels();
    force = true;
}
