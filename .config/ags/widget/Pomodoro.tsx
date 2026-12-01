import { Astal, Gtk } from "ags/gtk4"
import { createComputed, createState, For } from "ags"
import { Process } from "ags/process"
import { readFile, writeFile } from "ags/file"
import GLib from "gi://GLib"

type Phase = "work" | "break"
type Status = "idle" | "running" | "paused" | "pending"

type Profile = {
  id: string
  name: string
  work: number
  break: number
}

const CONFIG_PATH = GLib.build_filenamev([
  GLib.get_user_config_dir(),
  "ags",
  "pomodoro.json",
])

const DEFAULT_PROFILES: Profile[] = [
  { id: "classic", name: "Classic", work: 25 * 60, break: 5 * 60 },
  { id: "deep-work", name: "Deep Work", work: 50 * 60, break: 10 * 60 },
]

function isValidProfile(profile: any): profile is Profile {
  return (
    profile !== null &&
    typeof profile === "object" &&
    typeof profile.id === "string" &&
    typeof profile.name === "string" &&
    typeof profile.work === "number" &&
    profile.work > 0 &&
    typeof profile.break === "number" &&
    profile.break > 0
  )
}

function loadConfig(): { profiles: Profile[]; activeId: string } {
  try {
    const data = JSON.parse(readFile(CONFIG_PATH))
    const profiles = Array.isArray(data.profiles)
      ? data.profiles.filter(isValidProfile)
      : []

    if (profiles.length === 0) throw Error("no profiles")

    const activeId = profiles.some((p: Profile) => p.id === data.activeId)
      ? data.activeId
      : profiles[0].id

    return { profiles, activeId }
  } catch {
    return { profiles: DEFAULT_PROFILES, activeId: DEFAULT_PROFILES[0].id }
  }
}

const initial = loadConfig()

const [profiles, setProfiles] = createState<Profile[]>(initial.profiles)
const [activeId, setActiveId] = createState<string>(initial.activeId)
const [phase, setPhase] = createState<Phase>("work")
const [remaining, setRemaining] = createState(
  initial.profiles.find((p) => p.id === initial.activeId)!.work,
)
const [status, setStatus] = createState<Status>("idle")

const activeProfile = createComputed(() => {
  const list = profiles()
  return list.find((p) => p.id === activeId()) ?? list[0]
})

const durationOf = (target: Phase) =>
  target === "work" ? activeProfile().work : activeProfile().break

function persist(nextProfiles: Profile[], nextActiveId: string) {
  try {
    writeFile(
      CONFIG_PATH,
      JSON.stringify(
        { activeId: nextActiveId, profiles: nextProfiles },
        null,
        2,
      ),
    )
  } catch (error) {
    console.error("pomodoro: could not save profiles", error)
  }
}

let timer: ReturnType<typeof setInterval> | null = null
let pending: Phase | null = null
let notifier: Process | null = null

const dismissNotification = () => {
  if (notifier !== null) {
    notifier.kill()
    notifier = null
  }
}

const clearTimer = () => {
  if (timer !== null) {
    clearInterval(timer)
    timer = null
  }
}

const startPhase = (next: Phase) => {
  pending = null
  dismissNotification()
  clearTimer()
  setPhase(next)
  setRemaining(durationOf(next))
  setStatus("running")
  timer = setInterval(tick, 1000)
}

const pause = () => {
  clearTimer()
  setStatus("paused")
}

const finish = () => {
  clearTimer()

  const next: Phase = phase() === "work" ? "break" : "work"
  pending = next
  setPhase(next)
  setStatus("pending")
  requestConfirmation(next)
}

const tick = () => {
  const next = remaining() - 1

  if (next <= 0) {
    setRemaining(0)
    finish()
    return
  }

  setRemaining(next)
}

const requestConfirmation = (next: Phase) => {
  const isBreak = next === "break"
  const actionName = isBreak ? "start-break" : "start-work"
  const actionLabel = isBreak ? "Start break" : "Start focus"
  const summary = isBreak ? "Work session finished" : "Break finished"
  const minutes = Math.round(durationOf(next) / 60)
  const unit = minutes === 1 ? "minute" : "minutes"
  const body = isBreak
    ? `Start your ${minutes} ${unit} break?`
    : `Start the next ${minutes} ${unit} focus session?`

  let output = ""
  const proc = Process.subprocessv([
    "notify-send",
    "-a",
    "Pomodoro",
    "-i",
    "alarm-symbolic",
    "-t",
    "0",
    "-A",
    `${actionName}=${actionLabel}`,
    summary,
    body,
  ])

  notifier = proc

  proc.connect("stdout", (_self: Process, line: string) => {
    output += `${line}\n`
  })

  proc.connect("exit", () => {
    if (notifier === proc) notifier = null
    if (pending === next && output.trim() === actionName) startPhase(next)
  })
}

const start = () => {
  if (status() === "running") return

  if (status() === "idle") {
    startPhase("work")
    return
  }

  if (status() === "pending" && pending) {
    startPhase(pending)
    return
  }

  setStatus("running")
  timer = setInterval(tick, 1000)
}

const toggle = () => (status() === "running" ? pause() : start())

const reset = () => {
  pending = null
  dismissNotification()
  clearTimer()
  setPhase("work")
  setRemaining(durationOf("work"))
  setStatus("idle")
}

function formatTime(totalSeconds: number) {
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`
}

export default function Pomodoro() {
  let popover: Gtk.Popover | undefined
  let stack: Gtk.Stack | undefined
  let trigger: Gtk.Widget | undefined
  let hideTimeout: number | null = null
  let savedKeymode: number | null = null

  const [editingId, setEditingId] = createState<string | null>(null)

  let nameEntry: Gtk.Entry | undefined
  let focusSpin: Gtk.SpinButton | undefined
  let breakSpin: Gtk.SpinButton | undefined

  const cancelHide = () => {
    if (hideTimeout !== null) {
      GLib.source_remove(hideTimeout)
      hideTimeout = null
    }
  }

  const scheduleHide = () => {
    cancelHide()
    hideTimeout = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 400, () => {
      hideTimeout = null
      if (stack?.get_visible_child_name() !== "config") popover?.popdown()
      return GLib.SOURCE_REMOVE
    })
  }

  // The bar is a layer-shell surface, so it needs on-demand keyboard
  // interactivity while the config form is open, otherwise entries can't
  // be typed into. Restore the original mode when the config closes.
  const enableKeyboard = () => {
    const win = trigger?.get_root() as any
    if (!win || typeof win.get_keymode !== "function") return
    if (savedKeymode === null) savedKeymode = win.get_keymode()
    win.set_keymode(Astal.Keymode.ON_DEMAND)
  }

  const disableKeyboard = () => {
    const win = trigger?.get_root() as any
    if (!win || savedKeymode === null || typeof win.set_keymode !== "function")
      return
    win.set_keymode(savedKeymode)
    savedKeymode = null
  }

  const showPage = (name: "menu" | "config", keepOpen: boolean) => {
    if (!popover || !stack) return

    cancelHide()
    popover.popdown()
    stack.set_visible_child_name(name)

    if (name === "config") {
      popover.set_autohide(true)
      enableKeyboard()
    } else {
      popover.set_autohide(false)
      disableKeyboard()
    }

    if (keepOpen) {
      popover.popup()
      if (name === "config")
        GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
          nameEntry?.grab_focus()
          return GLib.SOURCE_REMOVE
        })
    }
  }

  const clearForm = () => {
    if (nameEntry) nameEntry.set_text("")
    if (focusSpin) focusSpin.set_value(25)
    if (breakSpin) breakSpin.set_value(5)
    setEditingId(null)
  }

  const selectProfile = (id: string) => {
    setActiveId(id)
    const profile = profiles().find((p) => p.id === id)
    if (profile && status() === "idle") setRemaining(profile.work)
    persist(profiles(), id)
  }

  const startEdit = (profile: Profile) => {
    setEditingId(profile.id)
    if (nameEntry) nameEntry.set_text(profile.name)
    if (focusSpin) focusSpin.set_value(Math.round(profile.work / 60))
    if (breakSpin) breakSpin.set_value(Math.round(profile.break / 60))
  }

  const submitForm = () => {
    const name = nameEntry?.get_text().trim() ?? ""
    if (!name) return

    const work = Math.max(1, Math.round(focusSpin?.get_value() ?? 25)) * 60
    const rest = Math.max(1, Math.round(breakSpin?.get_value() ?? 5)) * 60
    const editing = editingId()

    if (editing) {
      const next = profiles().map((p) =>
        p.id === editing ? { ...p, name, work, break: rest } : p,
      )
      setProfiles(next)
      persist(next, activeId())
      if (editing === activeId() && status() === "idle") setRemaining(work)
    } else {
      const next = [
        ...profiles(),
        { id: GLib.uuid_string_random(), name, work, break: rest },
      ]
      setProfiles(next)
      persist(next, activeId())
    }

    clearForm()
  }

  const removeProfile = (id: string) => {
    if (profiles().length <= 1) return

    const next = profiles().filter((p) => p.id !== id)
    setProfiles(next)

    let nextActiveId = activeId()
    if (nextActiveId === id) {
      nextActiveId = next[0].id
      setActiveId(nextActiveId)
      if (status() === "idle") setRemaining(next[0].work)
    }

    if (editingId() === id) clearForm()
    persist(next, nextActiveId)
  }

  const profileSelectButton = (profile: Profile) => (
    <button
      class={activeId.as((id) =>
        id === profile.id ? "profile-select active" : "profile-select",
      )}
      hexpand
      onClicked={() => selectProfile(profile.id)}
    >
      <box spacing={8} hexpand>
        <image
          iconName={activeId.as((id) =>
            id === profile.id
              ? "object-select-symbolic"
              : "radio-symbolic",
          )}
        />
        <label
          class="profile-name"
          label={profile.name}
          hexpand
          xalign={0}
          ellipsize={3}
        />
        <label
          class="profile-duration"
          label={`${Math.round(profile.work / 60)}m / ${Math.round(profile.break / 60)}m`}
        />
      </box>
    </button>
  )

  const menuPage = (
    <box class="pomodoro-menu" orientation={Gtk.Orientation.VERTICAL} spacing={8}>
      <label class="pomodoro-title" label="Pomodoro" halign={Gtk.Align.START} />

      <box class="profile-list" orientation={Gtk.Orientation.VERTICAL} spacing={2}>
        <For each={profiles}>
          {(profile: Profile) => (
            <box class="profile-row" spacing={4}>
              {profileSelectButton(profile)}
            </box>
          )}
        </For>
      </box>

      <button
        class="pomodoro-configure"
        onClicked={() => showPage("config", true)}
      >
        <box spacing={8}>
          <image iconName="preferences-system-symbolic" />
          <label label="Configure" />
        </box>
      </button>
    </box>
  )

  const configPage = (
    <box class="pomodoro-config" orientation={Gtk.Orientation.VERTICAL} spacing={8}>
      <box class="config-header" spacing={6}>
        <button
          class="profile-action"
          onClicked={() => showPage("menu", true)}
        >
          <image iconName="go-previous-symbolic" />
        </button>
        <label
          class="pomodoro-title"
          label="Profiles"
          hexpand
          xalign={0}
        />
        <button
          class="profile-action"
          onClicked={() => showPage("menu", false)}
        >
          <image iconName="window-close-symbolic" />
        </button>
      </box>

      <box class="profile-list" orientation={Gtk.Orientation.VERTICAL} spacing={2}>
        <For each={profiles}>
          {(profile: Profile) => (
            <box class="profile-row" spacing={4}>
              {profileSelectButton(profile)}

              <button
                class="profile-action"
                onClicked={() => startEdit(profile)}
              >
                <image iconName="document-edit-symbolic" />
              </button>

              <button
                class="profile-action"
                visible={profiles.as((list) => list.length > 1)}
                onClicked={() => removeProfile(profile.id)}
              >
                <image iconName="user-trash-symbolic" />
              </button>
            </box>
          )}
        </For>
      </box>

      <box class="profile-separator" />

      <label
        class="profile-form-title"
        xalign={0}
        label={editingId.as((id) => (id ? "Edit profile" : "New profile"))}
      />

      <entry
        class="profile-entry"
        placeholderText="Profile name"
        onActivate={submitForm}
        $={(self: Gtk.Entry) => (nameEntry = self)}
      />

      <box class="profile-form-row" spacing={6}>
        <label label="Focus (min)" hexpand xalign={0} />
        <Gtk.SpinButton
          $={(self: Gtk.SpinButton) => {
            focusSpin = self
            self.set_range(1, 180)
            self.set_digits(0)
            self.set_value(25)
          }}
        />
      </box>

      <box class="profile-form-row" spacing={6}>
        <label label="Break (min)" hexpand xalign={0} />
        <Gtk.SpinButton
          $={(self: Gtk.SpinButton) => {
            breakSpin = self
            self.set_range(1, 60)
            self.set_digits(0)
            self.set_value(5)
          }}
        />
      </box>

      <box class="profile-form-actions" spacing={6}>
        <button class="profile-submit" onClicked={submitForm}>
          <label
            label={editingId.as((id) => (id ? "Save" : "Add profile"))}
          />
        </button>
        <button
          class="profile-cancel"
          visible={editingId.as((id) => id !== null)}
          onClicked={clearForm}
        >
          <label label="Cancel" />
        </button>
      </box>
    </box>
  )

  const contentStack = (
    <stack
      class="pomodoro-popover"
      hhomogeneous={false}
      vhomogeneous={false}
      transitionType={Gtk.StackTransitionType.CROSSFADE}
      transitionDuration={150}
      $={(self: Gtk.Stack) => {
        stack = self
        self.add_named(menuPage, "menu")
        self.add_named(configPage, "config")
        self.set_visible_child_name("menu")
      }}
    />
  )

  const configPopover = (
    <popover
      autohide={false}
      $={(self: Gtk.Popover) => {
        self.connect("closed", () => {
          disableKeyboard()
          stack?.set_visible_child_name("menu")
        })
      }}
    >
      {contentStack}
    </popover>
  )

  const showTime = status.as((s) => s === "running" || s === "paused")

  return (
    <button
      class="pomodoro"
      onClicked={() => {
        toggle()
        popover?.popdown()
      }}
      $={(self: Gtk.Button) => {
        trigger = self
        configPopover.set_parent(self)
        popover = configPopover

        const motion = new Gtk.EventControllerMotion()
        motion.connect("enter", () => {
          cancelHide()
          if (popover?.get_visible()) return
          configPopover.set_autohide(false)
          stack?.set_visible_child_name("menu")
          popover?.popup()
        })
        motion.connect("leave", scheduleHide)
        self.add_controller(motion)

        const popMotion = new Gtk.EventControllerMotion()
        popMotion.connect("enter", cancelHide)
        popMotion.connect("leave", scheduleHide)
        configPopover.add_controller(popMotion)

        const rightClick = new Gtk.GestureClick({ button: 3 })
        rightClick.connect("pressed", () => {
          reset()
          stack?.set_visible_child_name("menu")
          popover?.popdown()
        })
        self.add_controller(rightClick)
      }}
    >
      <box spacing={4} valign={Gtk.Align.CENTER}>
        <image
          class={status.as((s) =>
            s === "running" ? "pomodoro-icon running" : "pomodoro-icon",
          )}
          iconName={status.as((s) =>
            s === "running"
              ? "media-playback-pause-symbolic"
              : "media-playback-start-symbolic",
          )}
        />
        <label
          class="pomodoro-time"
          visible={showTime}
          label={remaining.as(formatTime)}
        />
      </box>
    </button>
  )
}
