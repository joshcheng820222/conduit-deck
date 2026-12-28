import SwiftUI
import ConduitDeckKit

struct IxPairsView: View {
    @Environment(AppStore.self) private var store

    @State private var entryNodeId: Int64 = 0
    @State private var exitNodeId: Int64 = 0
    @State private var saving = false

    private var entries: [NodeView] { store.nodes.filter { $0.role == .entry } }
    private var exits: [NodeView] { store.nodes.filter { $0.role == .exit } }

    var body: some View {
        List {
            Section("新增配对") {
                Picker("前置入口 (Entry)", selection: $entryNodeId) {
                    Text("请选择").tag(Int64(0))
                    ForEach(entries) { n in Text(n.name).tag(n.id) }
                }
                Picker("IX 出口 (Exit)", selection: $exitNodeId) {
                    Text("请选择").tag(Int64(0))
                    ForEach(exits) { n in Text(n.name).tag(n.id) }
                }
                Button {
                    Task { await addPair() }
                } label: {
                    Label("添加并保存配对", systemImage: "plus.circle")
                }
                .disabled(saving || entryNodeId == 0 || exitNodeId == 0)
            }

            Section("已配对关系 (\(store.ixPairs.count))") {
                if store.ixPairs.isEmpty {
                    Text("暂无 IX 配对记录")
                        .foregroundStyle(RackColors.textMuted)
                } else {
                    ForEach(store.ixPairs) { pair in
                        HStack {
                            Text(store.node(for: pair.entryNodeId)?.name ?? "#\(pair.entryNodeId)")
                                .font(.system(size: 13.5, weight: .semibold))
                            Image(systemName: "arrow.right")
                                .font(.system(size: 11))
                                .foregroundStyle(RackColors.accent)
                            Text(store.node(for: pair.exitNodeId)?.name ?? "#\(pair.exitNodeId)")
                                .font(.system(size: 13.5, weight: .semibold))
                            Spacer()
                        }
                    }
                    .onDelete { offsets in
                        var updated = store.ixPairs
                        updated.remove(atOffsets: offsets)
                        Task { _ = await store.saveIxPairs(updated) }
                    }
                }
            }
        }
        .rackListStyle()
        .navigationTitle("IX 节点配对")
        .inlineNavTitle()
        .task {
            await store.fetchIxPairs()
        }
    }

    private func addPair() async {
        let newPair = IxNodePair(entryNodeId: entryNodeId, exitNodeId: exitNodeId)
        if store.ixPairs.contains(newPair) {
            store.notify("该配对已存在")
            return
        }
        saving = true
        defer { saving = false }
        var updated = store.ixPairs
        updated.append(newPair)
        if await store.saveIxPairs(updated) {
            entryNodeId = 0
            exitNodeId = 0
        }
    }
}
