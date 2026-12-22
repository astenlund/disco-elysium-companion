package command

import (
	"fmt"
	"os"
	"strings"
	"time"

	j "companion-core/jsondoc"
)

// The scenarios of this file start from an outbox that an interrupted command, a full disk or a damaged file left behind.
func init() {
	for name, scenario := range map[string]func(*fixture){
		"turn-other-money":             otherMoney,
		"consumer-abandon":             abandon,
		"consumer-abandon-interrupted": interruptedAbandon,
		"publish-broken-ledgers":       brokenLedgers,
		"publish-odd-names":            oddNames,
		"publish-changed-after-settle": changedAfterSettlement,
		"publish-odd-records":          oddRecords,
		"publish-repeated-repairs":     repeatedRepairs,
		"publish-last-sequence":        lastSequence,
		"publish-same-save-again":      sameSaveAgain,
		"settle-deferred-baseline":     deferredBaseline,
		"publish-refused-repairs":      refusedRepairs,
		"publish-behind-baseline":      behindBaseline,
		"publish-snapshot":             snapshot,
		"commands-invalid-marker":      invalidMarker,
	} {
		scenarios[name] = scenario
	}
}

const ledgerFile = "state/outbox/ledger.json"

func (f *fixture) publish(options ...string) step {
	f.t.Helper()
	return f.run("publish", append([]string{"-Principal", principal}, options...)...)
}

func (f *fixture) repair(operation string) step {
	f.t.Helper()
	return f.publish("-Resync", "-RepairOperationId", operation)
}

func (f *fixture) own(owner string, options ...string) step {
	f.t.Helper()
	return f.run("consumer", append([]string{"-Owner", owner}, options...)...)
}

// published starts a scenario with two pending records.
func (f *fixture) published() {
	f.t.Helper()
	f.save("s-a.zip", 0)
	f.own("runtime")
	f.publish()
	f.save("s-b.zip", 5, clues(2))
	f.publish()
}

func otherMoney(f *fixture) {
	f.save("s-a.zip", 0)
	f.run("turn-context")
	f.save("s-b.zip", 5, set("/character/money/currency", `"shell"`))
	f.run("update")
	f.run("diff", "-Peek")
	f.run("diff")
	f.run("turn-context")
	f.run("last-eventful-span")
	f.own("runtime")
	f.publish()
	f.repair("repair-1")
}

func abandon(f *fixture) {
	f.own("bridge", "-AbandonUndelivered")
	f.save("s-a.zip", 0)
	f.run("turn-context")
	f.own("bridge")
	f.own("bridge", "-DeliveryConfirmed")
	f.own("bridge", "-AbandonUndelivered")
	f.own("bridge", "-AbandonUndelivered")
	f.run("turn-context")
	f.write("state/consumer.json", "")
	f.own("bridge", "-AbandonUndelivered")
	f.own("runtime")
	f.publish("-RequireRecord")
	f.save("s-b.zip", 5, clues(2))
	f.publish()
	f.save("s-c.zip", 6, clues(3))
	f.publish()
	f.replace(record(2), `"kind":"consumed"`, `"kind":"other"`)
	f.own("bridge", "-AbandonUndelivered")
	f.run("turn-context")
	f.write(record(9), "{")
	f.own("bridge", "-AbandonUndelivered")
}

func interruptedAbandon(f *fixture) {
	f.published()
	f.write(record(1), "{")
	marker, second := f.read("state/consumer.json"), f.read(record(2))

	// The command ended after it removed the baseline.
	f.remove("state/baseline.json")
	f.own("bridge", "-AbandonUndelivered")

	// The command ended after it wrote the ledger.
	f.write("state/consumer.json", marker)
	f.write(record(1), "{")
	f.write(record(2), second)
	f.own("bridge", "-AbandonUndelivered")

	// The command ended before it wrote the marker.
	f.write("state/consumer.json", marker)
	f.own("bridge", "-AbandonUndelivered")
	f.run("turn-context")
}

func brokenLedgers(f *fixture) {
	f.save("s-a.zip", 0)
	f.own("runtime")
	f.publish()
	delivery := f.delivery(1)
	f.run("settle", delivery...)
	good := f.read(ledgerFile)
	stone := good[strings.Index(good, `"settled":[`)+len(`"settled":[`) : len(good)-2]
	refused := strings.NewReplacer(`"outcome":"delivered"`, `"outcome":"quarantined"`, `"journalId":"journal-1"`, `"journalId":null`, `"eventId":"event-1"`, `"eventId":null`).Replace(stone)
	incarnation, hash := f.member(ledgerFile, "incarnationId"), delivery[3]
	logicalID := `"logicalOutboxId":"` + incarnation + `-1"`
	replaceStone := func(old, new string) string {
		if !strings.Contains(stone, old) {
			f.t.Fatalf("the tombstone %s does not hold %s", stone, old)
		}
		return strings.Replace(good, stone, strings.Replace(stone, old, new, 1), 1)
	}
	minute := 0
	for _, ledger := range []string{
		"", "[]", good + "x", "\ufeff" + good,
		strings.Replace(good, `"outboxLedgerVersion":1`, `"outboxLedgerVersion":2`, 1),
		strings.Replace(good, `"highWaterSequence":1`, `"highWaterSequence":0`, 1),
		strings.Replace(good, `"highWaterSequence":1`, `"highWaterSequence":9007199254740992`, 1),
		strings.Replace(good, `"highWaterSequence":1`, `"highWaterSequence":1,"other":1`, 1),
		strings.Replace(good, stone, stone+","+stone, 1),
		replaceStone(`"sequence":1`, `"sequence":0`),
		replaceStone(`"outcome":"delivered"`, `"outcome":"Delivered"`),
		replaceStone(`"outcome":"delivered"`, `"outcome":"abandoned"`),
		replaceStone(`"kind":"consumed"`, `"kind":null`),
		replaceStone(`"kind":"consumed"`, `"kind":"other"`),
		replaceStone(logicalID, `"logicalOutboxId":"`+strings.Repeat("a", 32)+`-2"`),
		replaceStone(`"journalId":"journal-1"`, `"journalId":null`),
		replaceStone(`"eventId":"event-1"`, `"eventId":""`),
		replaceStone(`"recordSha256":"`+hash+`"`, `"recordSha256":"`+strings.ToUpper(hash)+`"`),
		strings.Replace(strings.Replace(good, stone, "", 1), incarnation+`"`, incarnation+`\n"`, 1),
		// These two are valid.
		strings.Replace(good, stone, refused, 1),
		strings.Replace(good, stone, strings.NewReplacer(logicalID, `"logicalOutboxId":null`, `"kind":"consumed"`, `"kind":null`).Replace(refused), 1),
	} {
		minute++
		f.write(ledgerFile, ledger)
		f.save(fmt.Sprintf("s-b%02d.zip", minute), minute, clues(1+minute))
		f.publish()
		for _, name := range f.records() {
			f.remove(name)
		}
	}
}

// records returns the files that have the name of a record.
func (f *fixture) records() []string {
	f.t.Helper()
	entries, err := os.ReadDir(f.path("state/outbox"))
	f.must(err)
	var names []string
	for _, entry := range entries {
		var sequence int64
		if count, _ := fmt.Sscanf(entry.Name(), "event-%d.json", &sequence); count == 1 && strings.HasSuffix(entry.Name(), ".json") {
			names = append(names, "state/outbox/"+entry.Name())
		}
	}
	return names
}

func oddNames(f *fixture) {
	f.save("s-a.zip", 0)
	f.own("runtime")
	token := strings.Repeat("c", 32)
	for _, name := range []string{
		"event-0000000000000000.json", "event-9007199254740992.json", "event-9999999999999999.json", "event-1.json", "Event-0000000000000005.json", "event-0000000000000001.json.x",
		"event-9999999999999999.json." + token + ".tmp", "event-0000000000000000.json." + token + ".bak",
		"event-0000000000000007.json." + token + ".tmp", "event-0000000000000007.json." + token + ".bak", "ledger.json." + token + ".tmp", "ledger.json." + token + ".bak",
		"other.json." + token + ".tmp", "ledger.json." + strings.ToUpper(token) + ".tmp",
		"quarantine/event-9999999999999999.json." + token + ".invalid", "quarantine/other.txt",
	} {
		f.write("state/outbox/"+name, "x")
	}
	f.publish()
	f.run("settle", f.delivery(1)...)
	f.own("bridge")
	f.run("turn-context")
	f.own("runtime")
	f.repair("repair-1")
	f.own("bridge", "-DeliveryConfirmed")
	f.own("bridge", "-AbandonUndelivered")
	f.own("runtime")
}

func changedAfterSettlement(f *fixture) {
	f.published()
	kept := f.read(record(1))
	delivered := f.delivery(1)
	f.run("settle", delivered...)
	changed := strings.Replace(kept, `"principal":"`+principal+`"`, `"principal":"other"`, 1)
	f.write(record(1), changed)
	f.publish()
	f.run("settle", delivered...)
	f.own("bridge", "-DeliveryConfirmed")
	f.repair("repair-1")
	f.write(record(1), "{")
	f.publish()
	f.repair("repair-2")
	f.run("settle", delivered...)
	f.publish()
	f.write(record(1), changed)
	release := f.hold(record(1), readable)
	f.own("bridge", "-AbandonUndelivered")
	release()
	f.own("bridge", "-AbandonUndelivered")
	f.own("runtime")
	f.publish()
}

func oddRecords(f *fixture) {
	f.published()
	first, original, ledger := f.read(record(1)), f.read(record(2)), f.read(ledgerFile)
	delivered := f.delivery(2)
	for index, content := range []string{
		"",
		strings.Repeat("x", j.StateEvent.Bytes+10),
		"\ufeff" + original,
		strings.Replace(original, `"stateEventVersion":1`, `"stateEventVersion":2`, 1),
		strings.Replace(original, `"sequence":2`, `"sequence":3`, 1),
		strings.ReplaceAll(original, `"schemaVersion":2`, `"schemaVersion":3`),
		strings.ReplaceAll(original, `"adapterVersion":2`, `"adapterVersion":3`),
	} {
		// A repair leaves a tombstone, which would refuse the next content before anything reads it.
		for _, name := range f.records() {
			f.remove(name)
		}
		f.write(ledgerFile, ledger)
		f.write(record(1), first)
		f.write(record(2), content)
		f.publish()
		f.run("settle", with(delivered, 3, f.hash(record(2)))...)
		f.repair(fmt.Sprintf("repair-%d", index))
		f.run("settle", with(delivered, 3, f.hash(record(1)))...)
	}
}

func repeatedRepairs(f *fixture) {
	f.published()
	f.repair("repair-1")
	f.write(record(2), "{")
	f.repair("repair-1")
	for _, sequence := range []int{1, 3} {
		f.run("settle", f.delivery(sequence)...)
	}
	f.repair("repair-1")
	f.save("s-c.zip", 6, clues(3))
	f.publish()
	f.write(record(4), "{")
	f.repair("repair-1")
	f.repair("repair-1")
	f.write(record(5), "{")
	release := f.hold(ledgerFile, readable)
	f.repair("repair-1")
	release()
	f.repair("repair-1")
	release = f.hold(record(6), readable)
	f.publish()
	release()
}

func lastSequence(f *fixture) {
	f.save("s-a.zip", 0)
	f.own("runtime")
	f.write(ledgerFile, fmt.Sprintf(`{"outboxLedgerVersion":1,"incarnationId":"%s","highWaterSequence":%d,"settled":[]}`, strings.Repeat("b", 32), j.MaximumSequence-1))
	f.publish()
	f.run("settle", f.delivery(int(j.MaximumSequence))...)
	f.run("settle", "-LogicalOutboxId", fmt.Sprintf("%s-%d", strings.Repeat("b", 32), j.MaximumSequence+1), "-RecordSha256", strings.Repeat("a", 64), "-JournalId", "j", "-EventId", "e")
	f.publish("-RequireRecord")
	f.repair("repair-1")
}

// deferredBaseline settles the newest record right after a publication that could not write the baseline.
func deferredBaseline(f *fixture) {
	f.save("s-a.zip", 0)
	f.own("runtime")
	f.publish()
	f.run("settle", f.delivery(1)...)
	f.save("s-b.zip", 5, clues(2))
	release := f.hold("state/baseline.json", readable)
	f.publish()
	release()
	f.run("settle", f.delivery(2)...)
	f.publish()
}

func refusedRepairs(f *fixture) {
	f.published()
	f.write(record(2), "{")

	// The new record cannot take its name, so the refused one stays in place.
	f.folder(record(3))
	f.repair("repair-1")
	f.remove(record(3))
	f.repair("repair-1")

	// A delivered repair whose own file changed cannot settle that file.
	f.run("settle", f.delivery(3)...)
	f.write(record(3), "{")
	f.repair("repair-1")
}

func behindBaseline(f *fixture) {
	f.published()
	for _, sequence := range []int{1, 2} {
		f.run("settle", f.delivery(sequence)...)
	}
	f.edit("state/baseline.json", set("/source/savedAt", `"2020-01-02T00:00:00.0000000Z"`))
	f.publish()
	f.publish("-RequireRecord")
	f.repair("repair-1")
}

func snapshot(f *fixture) {
	f.save("s-a.zip", 0)
	f.own("runtime")
	f.publish()
	f.run("settle", f.delivery(1)...)
	release := f.hold("state/baseline.json", readable)
	f.publish("-RequireRecord")
	release()
}

func invalidMarker(f *fixture) {
	f.save("s-a.zip", 0)
	f.own("runtime")
	good := f.read("state/consumer.json")
	for _, change := range [][2]string{{`"owner":"runtime"`, `"owner":"agent"`}, {`"owner":"runtime"`, `"owner":"runtime","other":1`}, {`"owner":"runtime"`, `"owner":"Runtime"`}} {
		f.write("state/consumer.json", good)
		f.replace("state/consumer.json", change[0], change[1])
		f.run("turn-context")
		f.publish()
	}
	f.own("runtime", "-AbandonUndelivered")
}

func sameSaveAgain(f *fixture) {
	f.published()

	// The same save with a digest that was generated at another time.
	f.edit("state/current.json", set("/generatedAt", `"2020-02-01T00:04:00.0000000Z"`))
	release := f.hold("state/baseline.json", readable)
	f.publish()
	release()
	f.publish()

	// A record comes back that is older than the baseline.
	first := f.read(record(1))
	for _, sequence := range []int{1, 2, 3} {
		f.run("settle", f.delivery(sequence)...)
	}
	f.write(record(1), first)
	f.remove(ledgerFile)
	f.save("s-c.zip", 6, clues(3))
	f.publish()
	f.must(os.Chtimes(f.path("saves/s-c.zip"), saveTime(7), saveTime(7).Add(time.Second)))
	f.publish()
}
