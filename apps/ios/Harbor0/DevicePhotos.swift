import SwiftUI
import Photos
import AVKit
import UniformTypeIdentifiers

// The Photos page's “This iPhone” tab: the photos and videos in this iPhone's library, newest first, each marked
// once the photo backup has saved it. Read from PhotoKit as the library is; nothing is downloaded from harbor0.

/// What the app calls this device in its copy: "iPhone" or "iPad".
enum ThisDevice {
    static let name = UIDevice.current.userInterfaceIdiom == .pad ? "iPad" : "iPhone"
    static let icon: Lucide = UIDevice.current.userInterfaceIdiom == .pad ? .tablet : .smartphone
}

/// Photo grid columns: three on iPhone, more as the width allows (iPad, landscape).
let photoGridColumns = [GridItem(.adaptive(minimum: 110), spacing: 3)]

/// One photo or video in the library.
struct DeviceAsset: Identifiable, @unchecked Sendable {
    let asset: PHAsset
    let id: String
    let date: Date?
    let video: Bool
}

private struct DeviceSection: Identifiable, @unchecked Sendable { let id: String; var items: [DeviceAsset] }

/// The library, newest first in months, read again when it changes.
@MainActor
final class DeviceLibrary: NSObject, ObservableObject, PHPhotoLibraryChangeObserver {
    @Published private var sections: [DeviceSection] = []
    @Published private(set) var loaded = false
    let images = PHCachingImageManager()
    private var observing = false

    /// The library's months, with only photos or videos when `video` is given.
    fileprivate func months(video: Bool?) -> [DeviceSection] {
        guard let video else { return sections }
        return sections.compactMap { section in
            let items = section.items.filter { $0.video == video }
            return items.isEmpty ? nil : DeviceSection(id: section.id, items: items)
        }
    }
    var all: [DeviceAsset] { sections.flatMap(\.items) }

    func load() async {
        let status = PHPhotoLibrary.authorizationStatus(for: .readWrite)
        // Fetching before iOS has asked would ask on its own: the tab asks first, with its reason.
        guard status == .authorized || status == .limited else { sections = []; loaded = true; return }
        if !observing { PHPhotoLibrary.shared().register(self); observing = true }
        sections = await Task.detached(priority: .userInitiated) { Self.fetch() }.value
        loaded = true
    }
    deinit { PHPhotoLibrary.shared().unregisterChangeObserver(self) }

    private nonisolated static func fetch() -> [DeviceSection] {
        let options = PHFetchOptions()
        options.includeHiddenAssets = false
        options.predicate = NSPredicate(format: "mediaType == %d || mediaType == %d", PHAssetMediaType.image.rawValue, PHAssetMediaType.video.rawValue)
        options.sortDescriptors = [NSSortDescriptor(key: "creationDate", ascending: false)]
        let formatter = DateFormatter()
        formatter.setLocalizedDateFormatFromTemplate("MMMM yyyy")
        var sections: [DeviceSection] = []
        PHAsset.fetchAssets(with: options).enumerateObjects { asset, _, _ in
            let date = asset.creationDate
            let month = date.map(formatter.string) ?? "Unknown date"
            let item = DeviceAsset(asset: asset, id: asset.localIdentifier, date: date, video: asset.mediaType == .video)
            if sections.last?.id == month { sections[sections.count - 1].items.append(item) }
            else { sections.append(DeviceSection(id: month, items: [item])) }
        }
        return sections
    }

    nonisolated func photoLibraryDidChange(_ changeInstance: PHChange) {
        Task { @MainActor in await self.load() }
    }
}

/// The tab: what is on this iPhone, with the backup's mark on what it has saved.
struct DevicePhotos<Controls: View>: View {
    @ObservedObject var library: DeviceLibrary
    let filter: PhotosScreen.Filter
    let grid: Bool
    @Binding var selecting: Bool
    @Binding var picked: Set<String>
    @ViewBuilder let controls: Controls
    @EnvironmentObject private var workspace: Workspace
    @Environment(\.tokens) private var tokens
    @State private var setup = false
    @State private var open: DeviceAsset?

    var body: some View {
        DeviceContent(photos: workspace.photos, library: library, filter: filter, grid: grid, controls: controls,
                      setup: $setup, open: $open, selecting: $selecting, picked: $picked)
            .task(id: workspace.photos.access) { await library.load() }
            .sheet(isPresented: $setup) { PhotoBackupSheet().environment(\.tokens, tokens).environmentObject(workspace) }
            .fullScreenCover(item: $open) { item in
                DeviceViewer(item: item, library: library, photos: workspace.photos).environment(\.tokens, tokens)
            }
    }
}

/// Watches the backup, so a photo is marked as soon as it is saved.
private struct DeviceContent<Controls: View>: View {
    @ObservedObject var photos: PhotoBackup
    @ObservedObject var library: DeviceLibrary
    let filter: PhotosScreen.Filter
    let grid: Bool
    let controls: Controls
    @Binding var setup: Bool
    @Binding var open: DeviceAsset?
    @Binding var selecting: Bool
    @Binding var picked: Set<String>
    @EnvironmentObject private var workspace: Workspace
    @Environment(\.tokens) private var tokens
    @Environment(\.openURL) private var openURL

    var body: some View {
        let saved = Set(photos.state?.saved.values.map(\.asset) ?? []).union(photos.copies.keys)
        if photos.access == .notDetermined {
            EmptyStateView(icon: ThisDevice.icon, title: "See the photos on this \(ThisDevice.name)",
                           description: "Allow harbor0 to read your photo library to see which photos and videos are backed up.") {
                Button("Allow access") { Task { await photos.askForAccess() } }
                    .harborButton(.primary).accessibilityIdentifier("deviceAllowAccess")
            }
        } else if !photos.allowed {
            EmptyStateView(icon: ThisDevice.icon, title: "harbor0 can’t see your photos",
                           description: "Allow access to your photos in Settings to see them here.") {
                Button("Open Settings") { if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) } }
                    .harborButton(.outline)
            }
        } else {
            let everything = library.all
            let videos = everything.filter(\.video).count
            let backedUp = everything.filter { saved.contains($0.id) }.count
            let sections = library.months(video: filter == .all ? nil : filter == .video)
            PhotoSelectBar(summary: !library.loaded ? "Finding photos and videos on this \(ThisDevice.name)…"
                           : "\(Format.count(everything.count - videos, "photo")) and \(Format.count(videos, "video")) · \(backedUp) backed up",
                           selecting: $selecting, picked: $picked, shown: sections.flatMap { $0.items.map(\.id) }) { controls }
                .accessibilityIdentifier("deviceSummary")
            if photos.state == nil {
                AlertBanner(tone: .neutral, text: "Photo backup is off, so photos on this \(ThisDevice.name) aren’t saved to harbor0.", actionLabel: "Back up photos") {
                    setup = true
                }.accessibilityIdentifier("deviceBackupOff")
            } else if photos.access == .limited {
                AlertBanner(tone: .warning, text: "harbor0 can see only some of your photos. Only those are shown and backed up.", actionLabel: "Choose more") {
                    if let scene = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene }).first,
                       let top = scene.keyWindow?.rootViewController {
                        PHPhotoLibrary.shared().presentLimitedLibraryPicker(from: top.presentedViewController ?? top)
                    }
                }
            }
            if !library.loaded {
                SkeletonRows(count: 4)
            } else if sections.isEmpty {
                EmptyStateView(icon: filter == .video ? .video : .image,
                               title: filter == .video ? "No videos on this \(ThisDevice.name)" : filter == .photo ? "No photos on this \(ThisDevice.name)" : "No photos or videos on this \(ThisDevice.name)",
                               description: "Photos and videos you take or save on this \(ThisDevice.name) appear here.")
            } else {
                ForEach(sections) { section in
                    VStack(alignment: .leading, spacing: 8) {
                        HStack(spacing: 6) {
                            Text(section.id).font(TypeScale.baseMedium.weight(.semibold))
                            Text("\(section.items.count)").font(TypeScale.xs).foregroundStyle(tokens.text3)
                        }.accessibilityAddTraits(.isHeader)
                        if grid {
                            LazyVGrid(columns: photoGridColumns, spacing: 3) {
                                ForEach(section.items) { item in
                                    DeviceTile(item: item, library: library, backedUp: saved.contains(item.id),
                                               selection: selecting ? picked.contains(item.id) : nil) { tap(item) }
                                }
                            }
                        } else {
                            LazyVStack(spacing: 0) {
                                ForEach(section.items) { item in
                                    DeviceRow(item: item, library: library, backedUp: saved.contains(item.id),
                                              selection: selecting ? picked.contains(item.id) : nil) { tap(item) }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    private func tap(_ item: DeviceAsset) {
        guard selecting else { open = item; return }
        if picked.contains(item.id) { picked.remove(item.id) } else { picked.insert(item.id) }
    }
}

/// The small tick on a photo the backup has saved: white with a soft shadow over a picture, else in `color`.
private struct BackedUpMark: View {
    var size: CGFloat = 13
    var color: Color? = nil
    var body: some View {
        Icon(.check, size: size, weight: 3.2)
            .foregroundStyle(color ?? .white)
            .shadow(color: color == nil ? .black.opacity(0.55) : .clear, radius: 1.5, y: 0.5)
            .accessibilityHidden(true)
    }
}

/// A library thumbnail, asked of PhotoKit as it scrolls into view (from iCloud too, when it isn't on the iPhone).
private struct DeviceThumbnail: View {
    let item: DeviceAsset
    let library: DeviceLibrary
    let side: CGFloat
    @Environment(\.tokens) private var tokens
    @State private var image: UIImage?
    @State private var request: PHImageRequestID?
    var body: some View {
        Color.clear
            .overlay {
                if let image { Image(uiImage: image).resizable().scaledToFill() }
                else { Icon(item.video ? .video : .image, size: 18).foregroundStyle(tokens.text3) }
            }
            .background(tokens.fill2)
            .clipped()
            .onAppear {
                let options = PHImageRequestOptions()
                options.deliveryMode = .opportunistic
                options.resizeMode = .fast
                options.isNetworkAccessAllowed = true
                let pixels = side * UIScreen.main.scale
                request = library.images.requestImage(for: item.asset, targetSize: CGSize(width: pixels, height: pixels),
                                                      contentMode: .aspectFill, options: options) { result, _ in
                    if let result { image = result }
                }
            }
            .onDisappear { if let request { library.images.cancelImageRequest(request) } }
    }
}

private func describe(_ item: DeviceAsset, backedUp: Bool) -> String {
    [item.video ? "Video" : "Photo", item.date.map { $0.formatted(date: .abbreviated, time: .shortened) }, backedUp ? "Backed up" : "Not backed up"]
        .compactMap { $0 }.joined(separator: ", ")
}

private struct DeviceTile: View {
    let item: DeviceAsset
    let library: DeviceLibrary
    let backedUp: Bool
    /// Whether it is picked, while picking.
    let selection: Bool?
    let open: () -> Void
    var body: some View {
        Button(action: open) {
            Color.clear.aspectRatio(1, contentMode: .fit)
                .overlay { DeviceThumbnail(item: item, library: library, side: 130) }
                .overlay(alignment: .bottomLeading) {
                    if item.video { Icon(.play, size: 12, filled: true).foregroundStyle(.white).padding(6).shadow(radius: 2) }
                }
                .overlay(alignment: .topTrailing) {
                    if backedUp { BackedUpMark().padding(6).accessibilityIdentifier("backedUpMark") }
                }
                .modifier(PickedMark(selection: selection))
                .clipped()
        }
        .buttonStyle(.plain)
        .accessibilityLabel(describe(item, backedUp: backedUp))
        .accessibilityAddTraits(selection == true ? .isSelected : [])
        .accessibilityIdentifier("device-photo")
    }
}

private struct DeviceRow: View {
    let item: DeviceAsset
    let library: DeviceLibrary
    let backedUp: Bool
    let selection: Bool?
    let open: () -> Void
    @Environment(\.tokens) private var tokens
    var body: some View {
        Button(action: open) {
            HStack(spacing: 12) {
                if let selection { CheckBox(checked: selection) }
                DeviceThumbnail(item: item, library: library, side: 44)
                    .frame(width: 44, height: 44)
                    .clipShape(RoundedRectangle(cornerRadius: 8))
                VStack(alignment: .leading, spacing: 2) {
                    Text(item.date.map { $0.formatted(date: .abbreviated, time: .shortened) } ?? "Unknown date")
                        .font(TypeScale.base).foregroundStyle(tokens.text).lineLimit(1)
                    Text(item.video ? "Video" : "Photo").font(TypeScale.xs).foregroundStyle(tokens.text2)
                }
                Spacer(minLength: 8)
                if backedUp {
                    HStack(spacing: 4) { BackedUpMark(size: 12, color: tokens.primary); Text("Backed up") }
                        .font(TypeScale.xs).foregroundStyle(tokens.text2)
                } else {
                    Text("Not backed up").font(TypeScale.xs).foregroundStyle(tokens.text3)
                }
            }
            .padding(.vertical, 8)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(describe(item, backedUp: backedUp))
        .accessibilityAddTraits(selection == true ? .isSelected : [])
        .accessibilityIdentifier("device-photo-row")
    }
}

/// A library photo or video, full screen, with whether the backup has it.
private struct DeviceViewer: View {
    let item: DeviceAsset
    let library: DeviceLibrary
    @ObservedObject var photos: PhotoBackup
    @Environment(\.dismiss) private var dismiss
    @State private var image: UIImage?
    @State private var player: AVPlayer?
    var body: some View {
        let backedUp = photos.state?.saved.values.contains { $0.asset == item.id } == true || photos.copies[item.id] != nil
        ZStack {
            Color.black.ignoresSafeArea()
            if let player { VideoPlayer(player: player).ignoresSafeArea(edges: .bottom) }
            else if let image { Image(uiImage: image).resizable().scaledToFit() }
            else { ProgressView().tint(.white) }
        }
        .safeAreaInset(edge: .top) {
            HStack {
                Button { dismiss() } label: { Icon(.x, size: 18).foregroundStyle(.white).frame(width: 40, height: 40) }
                    .background(.white.opacity(0.15), in: Circle())
                    .accessibilityLabel("Close").accessibilityIdentifier("deviceViewerClose")
                Spacer()
                Text(item.date.map { $0.formatted(date: .abbreviated, time: .shortened) } ?? "").font(TypeScale.sm).foregroundStyle(.white)
                Spacer()
                Color.clear.frame(width: 40, height: 40)
            }.padding(.horizontal, 16).padding(.vertical, 6)
        }
        .safeAreaInset(edge: .bottom) {
            HStack(spacing: 8) {
                if backedUp { BackedUpMark(size: 14) } else { Icon(.cloudUpload, size: 16).foregroundStyle(.white.opacity(0.7)) }
                Text(backedUp ? "Backed up to harbor0" : photos.state == nil ? "Not backed up. Photo backup is off." : "Not backed up yet")
                    .font(TypeScale.sm).foregroundStyle(.white)
            }
            .padding(.horizontal, 14).padding(.vertical, 8)
            .background(.white.opacity(0.12), in: Capsule())
            .padding(.bottom, player == nil ? 12 : 64)
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("deviceViewerStatus")
        }
        .task {
            if item.video {
                let options = PHVideoRequestOptions()
                options.isNetworkAccessAllowed = true
                options.deliveryMode = .automatic
                let playerItem: AVPlayerItem? = await withCheckedContinuation { continuation in
                    PHImageManager.default().requestPlayerItem(forVideo: item.asset, options: options) { result, _ in continuation.resume(returning: result) }
                }
                if let playerItem { player = AVPlayer(playerItem: playerItem); player?.play() }
            } else {
                let options = PHImageRequestOptions()
                options.deliveryMode = .highQualityFormat
                options.isNetworkAccessAllowed = true
                let side = max(UIScreen.main.bounds.width, UIScreen.main.bounds.height) * UIScreen.main.scale
                image = await withCheckedContinuation { continuation in
                    PHImageManager.default().requestImage(for: item.asset, targetSize: CGSize(width: side, height: side), contentMode: .aspectFit,
                                                          options: options) { result, _ in continuation.resume(returning: result) }
                }
            }
        }
        .onDisappear { player?.pause() }
    }
}

/// Copies library photos and videos to temporary files, as they are now (with edits), to send to other apps.
enum DeviceExport {
    static func files(_ assets: [PHAsset], progress: @escaping @MainActor @Sendable (String, Double?) -> Void) async throws -> [URL] {
        var urls: [URL] = []
        do {
            for (index, asset) in assets.enumerated() {
                try Task.checkCancellation()
                await progress(assets.count == 1 ? "Preparing to share…" : "Preparing \(index + 1) of \(assets.count)…", nil)
                urls.append(try await file(asset))
            }
        } catch { urls.forEach(FileTransfers.removePreview); throw error }
        return urls
    }
    private static func file(_ asset: PHAsset) async throws -> URL {
        let resources = PHAssetResource.assetResources(for: asset)
        // The edited version when there is one; otherwise the original.
        let order: [PHAssetResourceType] = asset.mediaType == .video ? [.fullSizeVideo, .video] : [.fullSizePhoto, .photo]
        guard let resource = order.lazy.compactMap({ type in resources.first { $0.type == type } }).first else {
            throw APIError(status: 0, message: "This photo couldn’t be read from your library.")
        }
        var name = resources.first { $0.type == (asset.mediaType == .video ? .video : .photo) }?.originalFilename ?? resource.originalFilename
        // An edited photo is saved as JPEG or HEIC whatever the original was: name it for what it is.
        if resource.type == .fullSizePhoto || resource.type == .fullSizeVideo,
           let ext = UTType(resource.uniformTypeIdentifier)?.preferredFilenameExtension {
            name = (name as NSString).deletingPathExtension + "." + ext
        }
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("HarborTransfers", isDirectory: true)
            .appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let target = directory.appendingPathComponent(name.isEmpty ? "Photo" : name)
        let options = PHAssetResourceRequestOptions()
        options.isNetworkAccessAllowed = true
        do {
            try await PHAssetResourceManager.default().writeData(for: resource, toFile: target, options: options)
        } catch { try? FileManager.default.removeItem(at: directory); throw error }
        return target
    }
}
