import SwiftUI

struct HomeView: View {
    @Environment(Fleet.self) private var fleet

    var body: some View {
        Group {
            if fleet.boats.isEmpty { Arrival() } else {
                List(fleet.boats) { BoatRow(boat: $0) }
                Button("Tell me when a boat needs me") { Task { await fleet.allowNotifications() } }
            }
        }
    }
}

/// The first time: where the yard's monitors live. The boats are found from there.
struct Arrival: View {
    @Environment(Fleet.self) private var fleet
    @State private var address = ""
    @State private var trying = false

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            Text("Paste the address of one of your monitors. Your boats are found from it.")
            TextField("Address", text: $address, prompt: Text("name.yard.example"))
            Button(trying ? "Knocking…" : "Connect") { Task { trying = true; await fleet.add(address); trying = false } }
                .disabled(address.isEmpty)
            Text("Your phone must be on the yard network.").font(.subheadline)
        }
    }
}
