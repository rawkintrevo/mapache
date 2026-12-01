import {Button} from "../common/Button.jsx";

export function remoteGuestImageOptions(host = {}) {
  const images = Array.isArray(host.guestImages) ? host.guestImages.filter((image) =>
    image && image.selectable === true && /^v[0-9]+$/.test(String(image.releaseTag || "")) &&
    image.capabilities?.terminal === true && image.capabilities?.chrome === true && image.capabilities?.npm === true) : [];
  images.sort((a, b) => Number(b.selectionOrder) - Number(a.selectionOrder));
  const options = images.slice(0, 3);
  const stable = images.find((image) => image.releaseTag === host.guestImageStableRelease);
  if (stable && !options.some((image) => image.releaseTag === stable.releaseTag)) {
    if (options.length >= 3) options.pop();
    options.push(stable);
  }
  return options;
}

export function RemoteGuestImageSelector({host, images, value, onChange, onRefresh, loading}) {
  if (host?.guestImageSelectionSupported !== true) {
    return <div className="workspace-remote-host-warning" role="alert">
      <p>Update and test the remote host helper to see its installed image releases.</p>
      <Button disabled={loading} type="button" variant="secondary" onClick={onRefresh}>
        Refresh host images
      </Button>
    </div>;
  }

  if (!images.length) {
    return <div className="workspace-remote-host-warning" role="alert">
      <p>No selectable remote VM images are installed. Install a compatible image, then refresh the host.</p>
      <Button disabled={loading} type="button" variant="secondary" onClick={onRefresh}>
        Refresh host images
      </Button>
    </div>;
  }

  return <div className="workspace-remote-image-choice">
    <label>
      <span>Guest image</span>
      <select required value={value} onChange={(event) => onChange(event.target.value)}>
        <option value="" disabled>Choose an available image</option>
        {images.map((image) => <option key={image.releaseTag} disabled={!image.available} value={image.releaseTag}>
          {image.label} · {image.releaseTag}{image.releaseTag === host.guestImageStableRelease ? " (default)" : ""}{image.available ? "" : " (not installed)"}
        </option>)}
      </select>
    </label>
    <p className="subtle">Choose an installed Ubuntu image with Mapache's agent, terminal, Node.js and npm.</p>
    <Button disabled={loading} type="button" variant="secondary" onClick={onRefresh}>
      Refresh image list
    </Button>
  </div>;
}
