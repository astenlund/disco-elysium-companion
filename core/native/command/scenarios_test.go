package command

import (
	"fmt"
	"os"
	"strings"
	"time"

	"companion-core/paritytest"
)

func set(path, raw string) paritytest.Change { return paritytest.Set(path, raw) }

// scenarios are the inputs that both cores ran. Each one starts from an empty companion root.
var scenarios = map[string]func(f *fixture){
	// The direct route.
	"turn": func(f *fixture) {
		f.save("s-a.zip", 0)
		f.run("turn-context")
		f.run("turn-context")
		f.save("s-b.zip", 5, day(2), clues(3), set("/session/time", `"09:10"`), set("/session/location", `"church"`), set("/character/xp", "20"),
			set("/character/money/minorUnits", "75"), set("/character/skills/0/value", "3"), set("/inventory/owned", `["hat","pen"]`), set("/inventory/equipped", `["pen"]`),
			set("/objectives/0/status", `"done"`), set("/extra/new", `{"list":[1,2.50,-0,1e3],"none":null}`))
		f.run("turn-context", "-Adapter", "STUB")
		f.save("s-c.zip", 6, clues(1))
		f.run("turn-context")
	},
	"turn-texts-and-numbers": func(f *fixture) {
		f.save("s-a.zip", 0, set("/character/money", `{"amount":0.1,"minorUnits":10,"minorUnitsPerUnit":100,"currency":"r\u00e9al"}`),
			set("/extra/text", `"\u00e5 \ud83d\ude00 <b>&'+\u0060 \u2028 \u007f \"\\ \/ \b\f\n\r\t"`), set("/extra/numbers", `[1.0,1,100e-2,12345678901234567890,0.000001,1E+2]`),
			set("/extra/Case", `{"b":1,"B":2,"\u00e5":3,"z":4,"\ud83d\ude00":5,"\uff5e":6}`))
		f.run("turn-context")
		f.save("s-\u00e5 +'\U0001F600.zip", 5, set("/character/money", `{"amount":0.4,"minorUnits":37,"minorUnitsPerUnit":100,"currency":"r\u00e9al"}`),
			set("/extra/text", `"\u00c5"`), set("/extra/numbers", `[1,1.0,1,12345678901234567891,1e-6,100]`),
			set("/extra/Case", `{"b":1,"B":3,"\u00e5":4,"z":4,"\ud83d\ude00":6,"\uff5e":7}`),
			set("/objectives", `[{"id":"TASK.\u00f6","title":"a+b","status":"active","acquired":{"day":1,"time":"08:00"},"resolved":null,"subobjectives":[`+
				`{"id":"TASK.one","title":"x","status":"locked","acquired":{"day":1,"time":"08:00"},"resolved":null,"subobjectives":null}]}]`))
		f.run("turn-context")
		f.run("diff", "-Peek")
	},
	"turn-loaded-older-save": func(f *fixture) {
		f.save("s-a.zip", 5, day(3), clues(9), set("/character/level", "2"))
		f.run("turn-context")
		f.save("s-b.zip", 10, day(1), set("/character/xp", "0"), set("/inventory/owned", `["hat"]`), set("/inventory/equipped", `[]`), set("/objectives", `[]`))
		f.run("turn-context")
	},
	"turn-newest-save": func(f *fixture) {
		f.save("s-a.zip", 5)
		f.save("s-B.zip", 5, clues(2))
		f.save("s-b.zip", 5, clues(3))
		f.save("other.zip", 9, clues(4))
		f.folder("saves/s-folder.zip")
		f.run("turn-context")
		f.remove("saves/s-b.zip")
		f.run("turn-context")
	},
	"turn-unrepresented-change": func(f *fixture) {
		f.save("s-a.zip", 0)
		f.run("turn-context")
		f.save("s-b.zip", 5, set("/character/vitals/0/value", "2"))
		f.run("turn-context")
	},
	"turn-excluded-paths": func(f *fixture) {
		f.settings["diffExcludePaths"] = []string{"/extra/case", "/extra/absent"}
		f.save("s-a.zip", 0)
		f.run("turn-context")
		f.save("s-b.zip", 5, clues(2), set("/extra/clock/slept", "true"))
		f.run("turn-context")
	},
	"turn-no-saves": func(f *fixture) {
		f.run("turn-context")
	},
	"turn-root": func(f *fixture) {
		f.save("s-a.zip", 0)
		f.runIn("saves", "turn-context")
		f.runIn(f.path("absent"), "turn-context")
	},
	"turn-configuration": func(f *fixture) {
		f.save("s-a.zip", 0)
		f.run("turn-context", "-Adapter", "other")
		f.run("turn-context", "-Adapter", "../stub")
		for _, member := range []string{"game", "adapterVersion", "saveDirectory", "saveGlob", "maxSourceBytes", "dumpCommand", "dumpEntrypointIndex", "digestCommand", "digestEntrypointIndex"} {
			f.settings = map[string]any{member: nil}
			f.run("turn-context")
		}
		for _, settings := range []map[string]any{
			{"unknown": 1}, {"game": ""}, {"adapterVersion": "2"}, {"adapterVersion": 9}, {"saveDirectory": "saves"}, {"saveDirectory": f.path("absent")},
			{"maxSourceBytes": 0}, {"dumpCommand": []string{}}, {"dumpCommand": []string{"{artifactRoot}/{unknown}", "{save}", "{dump}"}},
			{"dumpCommand": []string{"{artifactRoot}/absent.exe", "{save}", "{dump}"}}, {"dumpCommand": []string{"fake.exe", "{artifactRoot}", "{save}", "{dump}"}},
			{"dumpEntrypointIndex": 1}, {"diffExcludePaths": []string{"/session"}}, {"diffExcludePaths": []string{"/extra/list/0"}},
			{"ambientExtraPaths": []string{"/extra/a", "/extra/a"}}, {"diffExcludePaths": "x"},
		} {
			f.settings = settings
			f.run("turn-context")
		}
		for _, raw := range []string{"", "{", "[]", `{"game":"a","game":"b"}`, "{} x"} {
			f.rawConfig = &raw
			f.run("turn-context")
		}
		f.rawConfig = nil
		f.remove("adapters")
		f.settings = map[string]any{}
		f.folder("adapters/second")
		f.run("turn-context")
	},
	"turn-ownership": func(f *fixture) {
		f.save("s-a.zip", 0)
		f.write("state/consumer.json", `{"consumerVersion":1,"owner":"runtime","changedAt":"2020-01-01T00:00:00.0000000Z"}`)
		f.run("turn-context")
		f.run("diff")
		f.write("state/consumer.json", `{"consumerVersion":1,"owner":"bridge","changedAt":"2020-01-01T00:00:00.0000000Z"}`)
		f.write(record(1), "{}")
		f.run("turn-context")
		f.remove(record(1))
		f.write("state/consumer.json", `{"consumerVersion":2,"owner":"bridge","changedAt":"2020-01-01T00:00:00.0000000Z"}`)
		f.run("turn-context")
		release := f.hold("state/consumer.json", private)
		f.run("turn-context")
		release()
		f.remove("state/consumer.json")
		f.run("turn-context")
	},
	"commands-ownership": func(f *fixture) {
		f.save("s-a.zip", 0)
		f.run("turn-context")
		f.save("s-b.zip", 5, clues(2))
		f.write("state/consumer.json", `{"consumerVersion":1,"owner":"runtime","changedAt":"2020-01-01T00:00:00.0000000Z"}`)
		f.run("update")
		f.run("diff")
		f.run("diff", "-Peek")
		f.run("last-eventful-span")
		f.write("state/consumer.json", "{")
		f.run("diff")
		release := f.hold("state/consumer.json", private)
		f.run("diff")
		release()
		f.remove("state/consumer.json")
		f.write(record(1), "{}")
		f.run("diff")
		f.remove(record(1))
		f.run("diff")
	},
	"turn-adapter-failures": func(f *fixture) {
		for minute, change := range []paritytest.Change{fault("dump-exit"), fault("dump-missing"), fault("digest-exit"), fault("digest-missing"), fault("digest-garbage"),
			fault("digest-other-save"), set("/session/day", `"one"`), set("/game", `"other"`), verdict("rejected"), verdict("undecided"), clues(2)} {
			f.save(fmt.Sprintf("s-%02d.zip", minute), minute, change)
			f.run("turn-context")
		}
		f.settings["maxSourceBytes"] = 10
		f.save("s-99.zip", 99)
		f.run("turn-context")
	},
	"turn-newer-save-appears": func(f *fixture) {
		f.save("s-a.zip", 0, during("next/b", "saves/s-b.zip"))
		f.saveAt("next/b", 5, clues(2))
		f.run("turn-context")
		f.save("s-c.zip", 10, during("next/d", "saves/s-d.zip"))
		f.saveAt("next/d", 11, during("next/e", "saves/s-e.zip"))
		f.saveAt("next/e", 12, clues(4), during("next/f", "saves/s-f.zip"))
		f.saveAt("next/f", 13, clues(5))
		f.run("turn-context")
		f.run("turn-context")
	},
	"turn-configuration-changes": func(f *fixture) {
		f.write("next/config", "{")
		f.save("s-a.zip", 0, during("next/config", "adapters/stub/adapter.json"))
		f.run("turn-context")
		f.save("s-b.zip", 5, set("/during", `[["next/config","adapters/stub/adapter.json"],["next/c","saves/s-c.zip"]]`))
		f.saveAt("next/c", 6)
		f.run("turn-context")
		f.save("s-d.zip", 7, during("next/config", "adapters/stub/adapter.json"))
		f.run("update")
	},
	"save-globs": func(f *fixture) {
		for minute, name := range []string{"s-a1.zip", "s-[x].zip", "S-B1.ZIP", "s-c-.zip", "s-*.zip.bak", "t.zip", "s-\u00e5.zip"} {
			if strings.Contains(name, "*") {
				continue
			}
			f.save(name, minute, clues(minute+1))
		}
		for _, glob := range []string{"*", "S-*.ZIP", "s-[a-b]1.zip", "s-??.zip", "s-?.zip", "s-`[x`].zip", "s-[ab]?.zip", "s-[a`-c][-].zip", "[st]*.z?p", "s-[", "s-[b-a].zip", "s-[]a]1.zip", "s-[]1.zip", "s-[]", "none", "*.zip`"} {
			f.settings["saveGlob"] = glob
			f.run("last-eventful-span", "-MaxSaves", "2")
			f.run("turn-context")
		}
	},
	"turn-unreadable-save": func(f *fixture) {
		f.save("s-a.zip", 0)
		release := f.hold("saves/s-a.zip", private)
		f.run("turn-context")
		release()
		f.run("turn-context")
	},
	"turn-damaged-current": func(f *fixture) {
		f.save("s-a.zip", 0)
		f.run("turn-context")
		current := f.read("state/current.json")
		for _, change := range []func(){
			func() { f.write("state/current.json", "{") },
			func() { f.edit("state/current.json", set("/adapterVersion", "1")) },
			func() { f.edit("state/current.json", set("/game", `"other"`)) },
			func() { f.edit("state/current.json", set("/schemaVersion", "1")) },
			func() { f.edit("state/current.json", set("/source/domainId", `"`+strings.Repeat("a", 64)+`"`)) },
			func() { f.edit("state/current.json", verdict("rejected")) },
			func() { f.edit("state/current.json", verdict("undecided")) },
			func() { f.remove("state/current.json") },
		} {
			change()
			f.run("diff", "-Peek")
			f.run("turn-context")
			f.write("state/current.json", current)
		}
		release := f.hold("state/current.json", private)
		f.run("turn-context")
		f.run("diff")
		release()
	},
	"turn-damaged-baseline": func(f *fixture) {
		f.save("s-a.zip", 0)
		f.run("turn-context")
		f.save("s-b.zip", 5, clues(2))
		baseline := f.read("state/baseline.json")
		for _, change := range []func(){
			func() { f.write("state/baseline.json", "{") },
			func() { f.edit("state/baseline.json", set("/adapterVersion", "1")) },
			func() { f.edit("state/baseline.json", verdict("rejected")) },
			func() { f.edit("state/baseline.json", verdict("undecided")) },
			func() { f.remove("state/baseline.json") },
			func() { f.edit("state/baseline.json", set("/source/savedAt", `"2020-01-01T11:00:00.0000000Z"`)) },
		} {
			f.write("state/baseline.json", baseline)
			change()
			f.run("diff", "-Peek")
			f.run("turn-context")
		}
		release := f.hold("state/baseline.json", private)
		f.run("turn-context")
		f.run("diff")
		f.run("diff", "-Peek")
		release()
	},
	"turn-interrupted-writes": func(f *fixture) {
		f.save("s-a.zip", 0)
		f.run("turn-context")
		minute := 0
		for _, name := range []string{"current.json", "diff-since-last-read.json", "last-processed.json", "baseline.json"} {
			minute++
			f.save(fmt.Sprintf("s-b%d.zip", minute), minute, clues(1+minute))
			release := f.hold("state/"+name, readable)
			f.run("turn-context")
			release()
			f.run("turn-context")
		}
	},
	"turn-blocked-state": func(f *fixture) {
		f.save("s-a.zip", 0)
		f.write("state", "a file")
		f.run("turn-context")
		f.remove("state")
		f.folder("state/cycle.lock")
		f.run("turn-context")
		f.remove("state/cycle.lock")
		f.folder("state/consume.lock")
		f.run("turn-context")
		f.remove("state/consume.lock")
		release := f.hold("state/consume.lock", private)
		f.run("turn-context")
		f.run("diff")
		release()
	},
	"maintenance": func(f *fixture) {
		f.save("s-a.zip", 0)
		all := func() {
			f.run("turn-context")
			f.run("diff")
			f.run("last-eventful-span")
			f.run("publish", "-Principal", principal)
			f.run("settle")
			f.run("consumer")
		}
		f.write(".tmp/state-extraction-v2-maintenance.json", `{"result":"maintenance","bypassToken":"`+strings.Repeat("b", 64)+`"}`)
		all()
		f.write(".tmp/state-extraction-v2-maintenance.json", "{")
		f.run("turn-context")
		f.remove(".tmp/state-extraction-v2-maintenance.json")
		f.write(".tmp/state-extraction-v2-cutover.json", `{}`)
		f.run("turn-context")
	},
	"update-refusals": func(f *fixture) {
		f.save("s-a.zip", 0)
		f.write(".tmp/state-extraction-v2-maintenance.json", "{")
		f.run("update")
		f.remove(".tmp")
		f.folder("state/cycle.lock")
		f.run("update")
		f.remove("state")
		f.write("state", "a file")
		f.run("update")
	},
	"residue": func(f *fixture) {
		f.save("s-a.zip", 0)
		token := strings.Repeat("c", 32)
		other := strings.Repeat("d", 32)
		old := time.Now().Add(-2 * time.Hour)
		for _, name := range []string{".tmp/work-cycle-" + token + ".lease", ".tmp/work-cycle-" + token + "-save.zip", ".tmp/work-walk-3-" + other + "-dump.json",
			".tmp/unrelated.txt", "state/current.json." + token + ".tmp", "state/other.json." + token + ".tmp"} {
			f.write(name, "x")
			f.must(os.Chtimes(f.path(name), old, old))
		}
		f.write(".tmp/work-cycle-"+other+".lease", "")
		f.write("state/baseline.json."+other+".tmp", "x")
		held := strings.Repeat("e", 32)
		for _, name := range []string{".tmp/work-cycle-" + held + ".lease", ".tmp/work-cycle-" + held + "-dump.json"} {
			f.write(name, "x")
			f.must(os.Chtimes(f.path(name), old, old))
		}
		release := f.hold(".tmp/work-cycle-"+held+".lease", private)
		f.run("turn-context")
		release()
		f.save("s-b.zip", 5)
		f.run("turn-context")
	},

	// The bare diff and the refresh on demand.
	"diff": func(f *fixture) {
		f.run("diff")
		f.save("s-a.zip", 0)
		f.run("update")
		f.run("diff", "-Peek")
		f.run("diff")
		f.run("diff")
		f.save("s-b.zip", 5, clues(2))
		f.run("update")
		f.run("diff", "-Peek")
		release := f.hold("state/baseline.json", readable)
		f.run("diff")
		release()
		release = f.hold("state/diff-since-last-read.json", readable)
		f.run("diff")
		release()
		f.settings["diffExcludePaths"] = []string{"/extra/absent"}
		f.run("diff")
		f.settings["game"] = ""
		f.run("diff")
		f.settings = map[string]any{"saveDirectory": f.path("absent"), "maxSourceBytes": nil}
		f.run("diff")
		f.runIn("saves", "diff")
		f.runIn(f.path("absent"), "diff")
	},
	"update": func(f *fixture) {
		f.run("update")
		f.save("s-a.zip", 0)
		f.run("update")
		f.run("update")
		f.save("s-b.zip", 5, fault("dump-exit"))
		f.run("update")
		f.save("s-c.zip", 6, verdict("undecided"))
		f.run("update")
		f.save("s-d.zip", 7, clues(4))
		f.run("update", "-Adapter", "other")
		f.settings["game"] = ""
		f.run("update")
		delete(f.settings, "game")
		for _, name := range []string{"current.json", "diff-since-last-read.json", "last-processed.json"} {
			release := f.hold("state/"+name, readable)
			f.run("update")
			release()
		}
		f.write("state/current.json", "{")
		f.run("update")
		f.write("state/baseline.json", "{")
		f.run("update")
		f.edit("state/current.json", set("/source/savedAt", `"2020-01-01T23:00:00.0000000Z"`))
		f.run("update")
		f.runIn("saves", "update")
		f.runIn(f.path("absent"), "update")
	},

	// The walk through older saves.
	"walk-found": func(f *fixture) {
		f.save("s-a.zip", 0)
		later := set("/session/time", `"08:30"`)
		f.save("s-b.zip", 5, clues(2), later)
		f.save("s-c.zip", 10, clues(2), later, set("/extra/clock/slept", "true"))
		f.save("s-d.zip", 15, clues(2), later)
		f.run("last-eventful-span")
		f.settings["diffExcludePaths"] = []string{"/extra/absent"}
		f.run("last-eventful-span")
		f.run("last-eventful-span", "-MaxSaves", "3")
		f.run("last-eventful-span", "-MaxSaves", "4")
		f.run("last-eventful-span", "-MaxSaves", "-1", "-MaxAgeHours", "0")
	},
	"walk-bounds": func(f *fixture) {
		f.run("last-eventful-span")
		f.save("s-a.zip", 0)
		f.run("last-eventful-span")
		f.save("s-b.zip", 60)
		f.run("last-eventful-span", "-MaxAgeHours", "1")
		f.save("s-c.zip", 121)
		f.run("last-eventful-span", "-MaxAgeHours", "1")
		f.run("last-eventful-span", "-MaxAgeHours", "2")
		f.run("last-eventful-span", "-MaxSaves", "2", "-MaxAgeHours", "2")
		f.run("last-eventful-span", "-MaxSaves", "3")
		f.run("last-eventful-span", "-MaxAgeHours", "2147483647")
	},
	"walk-default-bounds": func(f *fixture) {
		const hour = 60
		f.save("s-a.zip", 0)
		f.save("s-b.zip", 72*hour+1)
		f.run("last-eventful-span")
		for index := range 8 {
			f.save(fmt.Sprintf("s-c%d.zip", index), 72*hour+2+index)
		}
		f.run("last-eventful-span")
	},
	"diff-blocked-lock": func(f *fixture) {
		f.save("s-a.zip", 0)
		f.run("update")
		f.folder("state/consume.lock")
		f.run("diff")
	},
	"walk-failures": func(f *fixture) {
		f.save("s-a.zip", 0)
		f.save("s-b.zip", 5)
		f.run("last-eventful-span", "-Adapter", "other")
		release := f.hold("saves/s-a.zip", private)
		f.run("last-eventful-span")
		release()
		for _, change := range []paritytest.Change{fault("dump-exit"), fault("digest-exit"), verdict("rejected"), verdict("undecided")} {
			f.save("s-a.zip", 0, change)
			f.run("last-eventful-span", "-MaxSaves", "0")
		}
		f.settings["saveDirectory"] = f.path("absent")
		f.run("last-eventful-span")
	},

	"walk-save-changes": func(f *fixture) {
		f.save("s-a.zip", 0)
		f.save("s-b.zip", 5, during("next/a", "saves/s-a.zip"))
		f.saveAt("next/a", 1)
		f.save("s-c.zip", 10)
		f.run("last-eventful-span")
	},

	// The hand-over to the runtime.
	"consumer": func(f *fixture) {
		f.run("consumer")
		f.run("consumer", "-Owner", "Runtime")
		f.run("consumer", "-Owner", "bridge", "-DeliveryConfirmed", "-AbandonUndelivered")
		f.run("consumer", "-Owner", "runtime", "-DeliveryConfirmed")
		f.runIn("saves", "consumer", "-Owner", "runtime")
		f.runIn(f.path("absent"), "consumer", "-Owner", "runtime")
		f.run("consumer", "-Owner", "bridge")
		f.save("s-a.zip", 0)
		f.run("turn-context")
		f.run("consumer", "-Owner", "runtime")
		f.run("consumer", "-Owner", "runtime")
		f.run("turn-context")
		f.run("consumer", "-Owner", "bridge")
		f.run("publish", "-Principal", principal)
		f.run("consumer", "-Owner", "bridge", "-DeliveryConfirmed")
		f.run("consumer", "-Owner", "bridge", "-AbandonUndelivered")
		f.run("turn-context")
		f.run("consumer", "-Owner", "runtime")
		f.run("consumer", "-Owner", "bridge", "-DeliveryConfirmed")
		f.write("state/consumer.json", "{")
		f.run("consumer", "-Owner", "bridge")
		f.run("consumer", "-Owner", "runtime")
		f.run("consumer", "-Owner", "bridge", "-AbandonUndelivered")
	},
	"consumer-blocked": func(f *fixture) {
		f.save("s-a.zip", 0)
		f.run("consumer", "-Owner", "runtime")
		f.run("publish", "-Principal", principal)
		release := f.hold("state/consumer.json", private)
		f.run("consumer", "-Owner", "bridge", "-AbandonUndelivered")
		release()
		for _, name := range []string{"state/baseline.json", "state/outbox/ledger.json", "state/consumer.json"} {
			release := f.hold(name, readable)
			f.run("consumer", "-Owner", "bridge", "-AbandonUndelivered")
			release()
		}
		f.run("consumer", "-Owner", "bridge", "-AbandonUndelivered")
		f.folder("state/consume.lock.d")
		release = f.hold("state/consume.lock", private)
		f.run("consumer", "-Owner", "runtime")
		release()
		f.remove("state")
		f.write("state", "a file")
		f.run("consumer", "-Owner", "runtime")
	},
	"publish": func(f *fixture) {
		f.save("s-a.zip", 0)
		f.run("publish", "-Principal", principal)
		f.run("consumer", "-Owner", "runtime")
		f.run("publish", "-Principal", principal)
		f.run("publish", "-Principal", principal)
		f.run("publish", "-Principal", principal, "-RequireRecord")
		f.save("s-b.zip", 5, clues(2), day(2))
		f.run("publish", "-Principal", "\u00e5+1", "-RequireRecord")
		f.run("publish", "-Principal", principal, "-Resync", "-RepairOperationId", "repair-1")
		f.run("publish", "-Principal", principal, "-Resync", "-RepairOperationId", "repair-1")
		f.save("s-c.zip", 6, clues(3), set("/extra/text", `"<\u00e5>"`))
		f.run("publish", "-Principal", principal)
		f.run("publish", "-Principal", principal, "-Resync", "-RepairOperationId", "repair-1")
		f.run("publish", "-Principal", principal, "-Resync", "-RepairOperationId", "repair-2")
	},
	"publish-arguments": func(f *fixture) {
		f.save("s-a.zip", 0)
		f.run("publish")
		f.run("publish", "-Principal", strings.Repeat("p", 129))
		f.run("publish", "-Principal", "e\u0301")
		f.run("publish", "-Principal", principal, "-Resync")
		f.run("publish", "-Principal", principal, "-RepairOperationId", "r")
		f.run("publish", "-Principal", principal, "-Resync", "-RepairOperationId", "r", "-RequireRecord")
		f.run("publish", "-Principal", principal, "-Resync", "-RepairOperationId", "a\u0001")
		f.runIn("saves", "publish", "-Principal", principal)
		f.runIn(f.path("absent"), "publish", "-Principal", principal)
		f.run("publish", "-Principal", principal, "-Adapter", "other")
		f.settings["game"] = ""
		f.run("publish", "-Principal", principal)
	},
	"publish-refresh-failures": func(f *fixture) {
		f.run("consumer", "-Owner", "runtime")
		f.run("publish", "-Principal", principal)
		for minute, change := range []paritytest.Change{fault("dump-exit"), fault("digest-exit"), verdict("rejected"), verdict("undecided")} {
			f.save(fmt.Sprintf("s-%02d.zip", minute), minute, change)
			f.run("publish", "-Principal", principal)
		}
		f.save("s-50.zip", 50)
		release := f.hold("saves/s-50.zip", private)
		f.run("publish", "-Principal", principal)
		release()
		release = f.hold("state/current.json", private)
		f.run("publish", "-Principal", principal)
		release()
		f.folder("state/cycle.lock.d")
		f.remove("state/cycle.lock")
		f.folder("state/cycle.lock")
		f.run("publish", "-Principal", principal)
		f.remove("state/cycle.lock")
		f.run("publish", "-Principal", principal)
	},
	"publish-interrupted": func(f *fixture) {
		f.save("s-a.zip", 0)
		f.run("consumer", "-Owner", "runtime")
		f.run("publish", "-Principal", principal)
		baseline, cache := f.read("state/baseline.json"), f.read("state/diff-since-last-read.json")
		f.save("s-b.zip", 5, clues(2))
		f.run("publish", "-Principal", principal)

		// The command ended after it committed the record.
		f.write("state/baseline.json", baseline)
		f.write("state/diff-since-last-read.json", cache)
		f.write("state/outbox/event-0000000000000003.json."+strings.Repeat("e", 32)+".tmp", "{")
		f.save("s-c.zip", 6, clues(3))
		f.run("publish", "-Principal", principal)

		// One write after another fails.
		for minute, name := range []string{"state/baseline.json", "state/diff-since-last-read.json"} {
			f.save(fmt.Sprintf("s-d%d.zip", minute), 10+minute, clues(10+minute))
			release := f.hold(name, readable)
			f.run("publish", "-Principal", principal)
			release()
			f.run("publish", "-Principal", principal)
		}

		// The baseline of the pending records is lost.
		f.remove("state/baseline.json")
		f.run("publish", "-Principal", principal)
		f.write("state/baseline.json", "{")
		f.run("publish", "-Principal", principal)
	},
	"publish-damaged-outbox": func(f *fixture) {
		f.save("s-a.zip", 0)
		f.run("consumer", "-Owner", "runtime")
		f.run("publish", "-Principal", principal)
		f.save("s-b.zip", 5, clues(2))
		f.run("publish", "-Principal", principal)
		f.write("state/outbox/unrelated.txt", "x")

		f.remove("state/outbox/ledger.json")
		f.run("publish", "-Principal", principal)
		f.write("state/outbox/ledger.json", "{")
		f.run("publish", "-Principal", principal)

		first := f.read(record(1))
		f.write(record(1), "{")
		f.run("publish", "-Principal", principal)
		f.run("consumer", "-Owner", "bridge", "-DeliveryConfirmed")
		f.run("publish", "-Principal", principal, "-Resync", "-RepairOperationId", "repair-1")
		f.run("publish", "-Principal", principal)
		f.write(record(1), first)
		f.run("publish", "-Principal", principal)
		f.run("publish", "-Principal", principal, "-Resync", "-RepairOperationId", "repair-1")
		f.run("publish", "-Principal", principal, "-Resync", "-RepairOperationId", "repair-2")

		release := f.hold(record(3), private)
		f.run("publish", "-Principal", principal)
		release()
		f.remove("state/outbox")
		f.write("state/outbox", "a file")
		f.run("publish", "-Principal", principal)
	},
	"publish-newer-save-appears": func(f *fixture) {
		f.run("consumer", "-Owner", "runtime")
		f.save("s-a.zip", 0, during("next/b", "saves/s-b.zip"))
		f.saveAt("next/b", 5, clues(2))
		f.run("publish", "-Principal", principal)
	},
	"publish-blocked-files": func(f *fixture) {
		f.save("s-a.zip", 0)
		f.run("consumer", "-Owner", "runtime")
		f.folder(record(1))
		f.run("publish", "-Principal", principal)
		f.remove(record(1))
		f.remove("state/outbox/ledger.json")
		f.folder("state/outbox/ledger.json")
		f.run("publish", "-Principal", principal)
		f.remove("state/outbox/ledger.json")
		f.run("publish", "-Principal", principal)
		f.write(record(1), "{")
		f.write("state/outbox/quarantine", "a file")
		f.run("publish", "-Principal", principal, "-Resync", "-RepairOperationId", "repair-1")
		f.remove("state/outbox/quarantine")
		f.run("publish", "-Principal", principal, "-Resync", "-RepairOperationId", "repair-1")
	},
	"publish-crowded-outbox": func(f *fixture) {
		f.save("s-a.zip", 0)
		f.run("consumer", "-Owner", "runtime")
		f.run("publish", "-Principal", principal)
		f.write(record(1), "{")
		for index := range 64 {
			name := fmt.Sprintf("state/outbox/quarantine/%s.%032x.invalid", strings.TrimPrefix(record(index+2), "state/outbox/"), index+1)
			f.write(name, "x")
			f.must(os.Chtimes(f.path(name), saveTime(index), saveTime(index)))
		}
		f.run("publish", "-Principal", principal, "-Resync", "-RepairOperationId", "repair-1")
		for index := range 1024 {
			f.write(fmt.Sprintf("state/outbox/"+filler+"x%d", index), "")
		}
		f.save("s-b.zip", 5, clues(2))
		f.run("publish", "-Principal", principal)
		f.run("publish", "-Principal", principal, "-Resync", "-RepairOperationId", "repair-2")
		for index := range 10 {
			f.write(fmt.Sprintf("state/outbox/"+filler+"y%d", index), "")
		}
		f.run("publish", "-Principal", principal)
	},
	"publish-old-ledger": func(f *fixture) {
		f.save("s-a.zip", 0)
		f.run("consumer", "-Owner", "runtime")
		stones := func(count int, settled func(int) time.Time) string {
			var items []string
			for index := range count {
				items = append(items, fmt.Sprintf(`{"sequence":%d,"outcome":"abandoned","recordSha256":"%s","logicalOutboxId":"%s-%d","kind":"consumed","journalId":null,"eventId":null,"repairOperationId":null,"settledAt":"%s"}`,
					index+1, strings.Repeat("a", 64), strings.Repeat("b", 32), index+1, settled(index).UTC().Format("2006-01-02T15:04:05.0000000Z")))
			}
			return strings.Join(items, ",")
		}
		ledger := func(highWater int64, settled string) {
			f.write("state/outbox/ledger.json", fmt.Sprintf(`{"outboxLedgerVersion":1,"incarnationId":"%s","highWaterSequence":%d,"settled":[%s]}`, strings.Repeat("b", 32), highWater, settled))
		}
		now := time.Now()
		settleFirst := func() {
			f.run("publish", "-Principal", principal, "-RequireRecord")
			entries, err := os.ReadDir(f.path("state/outbox"))
			f.must(err)
			for _, entry := range entries {
				var sequence int
				if count, _ := fmt.Sscanf(entry.Name(), "event-%d.json", &sequence); count == 1 {
					f.run("settle", f.delivery(sequence)...)
				}
			}
		}
		ledger(3, stones(3, func(int) time.Time { return saveTime(0) }))
		settleFirst()
		// The oldest of them go first, wherever they lie in the ledger.
		ledger(514, stones(514, func(index int) time.Time { return now.Add(-time.Duration((index*7)%514+1) * time.Minute) }))
		settleFirst()
		ledger(9007199254740991, "")
		f.save("s-b.zip", 5, clues(2))
		f.run("publish", "-Principal", principal)
		for _, broken := range []string{stones(2, func(int) time.Time { return now })} {
			ledger(1, broken)
			f.run("publish", "-Principal", principal)
		}
	},
	"publish-refused-by-adapter": func(f *fixture) {
		f.save("s-a.zip", 0)
		f.run("consumer", "-Owner", "runtime")
		f.run("publish", "-Principal", principal)
		f.edit(record(1), set("/state/extra/verdict", `"rejected"`))
		f.run("publish", "-Principal", principal)
		f.run("publish", "-Principal", principal, "-Resync", "-RepairOperationId", "repair-1")
		f.edit(record(2), set("/state/extra/verdict", `"undecided"`))
		f.run("publish", "-Principal", principal, "-Resync", "-RepairOperationId", "repair-2")
	},
	"publish-full": func(f *fixture) {
		f.save("s-a.zip", 0)
		f.run("consumer", "-Owner", "runtime")
		for range 16 {
			f.run("publish", "-Principal", principal, "-RequireRecord")
		}
		f.run("publish", "-Principal", principal)
		f.run("publish", "-Principal", principal, "-RequireRecord")
		f.run("publish", "-Principal", principal, "-Resync", "-RepairOperationId", "repair-1")
	},
	"settle": func(f *fixture) {
		f.run("settle")
		f.save("s-a.zip", 0)
		f.run("consumer", "-Owner", "runtime")
		f.run("publish", "-Principal", principal)
		f.save("s-b.zip", 5, clues(2))
		f.run("publish", "-Principal", principal)
		first, second := f.delivery(1), f.delivery(2)
		f.run("settle", second...)
		f.run("settle", with(first, 3, strings.Repeat("0", 64))...)
		f.run("settle", with(first, 3, "x")...)
		f.run("settle", with(first, 3, strings.Repeat("A", 64))...)
		f.run("settle", with(first, 3, strings.Repeat("a", 64)+"\n")...)
		f.run("settle", with(first, 1, strings.Repeat("0", 32)+"-1\n")...)
		f.run("settle", with(first, 1, "x")...)
		f.run("settle", with(first, 5, "")...)
		f.run("settle", with(first, 7, "a\u0001")...)
		release := f.hold("state/outbox/ledger.json", readable)
		f.run("settle", first...)
		release()
		f.run("settle", first...)
		f.run("settle", first...)
		f.run("settle", with(first, 7, "event-9")...)
		f.run("settle", with(first, 3, strings.Repeat("0", 64))...)

		// The command ended after it wrote the ledger.
		kept := f.read(record(2))
		f.run("settle", second...)
		f.write(record(2), kept)
		f.run("settle", second...)
		f.write(record(2), kept)
		release = f.hold(record(2), readable)
		f.run("settle", second...)
		release()
		f.run("publish", "-Principal", principal, "-RequireRecord")

		unknown := with(first, 1, strings.Repeat("a", 32)+"-9")
		f.run("settle", unknown...)
		f.runIn("saves", "settle", first...)
		f.write("state/consumer.json", `{"consumerVersion":1,"owner":"bridge","changedAt":"2020-01-01T00:00:00.0000000Z"}`)
		f.run("settle", first...)
	},
}

// delivery returns the options that settle the record with a sequence.
func (f *fixture) delivery(sequence int) []string {
	f.t.Helper()
	return []string{"-LogicalOutboxId", f.member(record(sequence), "logicalOutboxId"), "-RecordSha256", f.hash(record(sequence)), "-JournalId", "journal-1", "-EventId", fmt.Sprintf("event-%d", sequence)}
}

// with returns options with another value at an index.
func with(options []string, index int, value string) []string {
	changed := append([]string{}, options...)
	changed[index] = value
	return changed
}
