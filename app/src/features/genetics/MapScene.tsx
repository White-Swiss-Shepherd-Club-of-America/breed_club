/**
 * The genetic map in three dimensions. Frames are drawn only when something changes:
 * the camera, the size, the data or the highlighted dog.
 */
import { useEffect, useId, useRef } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { fitPoints, mapSummary, pickNearest } from "@breed-club/shared/genetics";
import { BUTTON, MARKS, RING_COLOR } from "./mapStyle";
import type { MapPoint } from "./useGenetics";

export interface MapViewProps {
  points: MapPoint[];
  onHover(point: MapPoint | null): void;
  /** The dog to ring. */
  highlightId?: string;
}

/** Sizes in the units of the map, which runs from -1 to 1. */
const RADIUS = { other: 0.032, mine: 0.055, focus: 0.12 };
const CAMERA_DISTANCE = 5.6;
const FIELD_OF_VIEW = 35;
/** Radians an arrow key turns the map, and how much + or - zooms. */
const TURN = Math.PI / 24;
const ZOOM = 1.15;

type Scene = ReturnType<typeof createScene>;

function createScene(
  holder: HTMLDivElement,
  gl: WebGL2RenderingContext,
  canvas: HTMLCanvasElement,
  onHover: (point: MapPoint | null) => void
) {
  const renderer = new THREE.WebGLRenderer({ canvas, context: gl });
  renderer.setClearColor("#ffffff");
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(FIELD_OF_VIEW, 1, 0.1, 50);
  camera.position.set(0.45, 0.35, 1).setLength(CAMERA_DISTANCE);

  const controls = new OrbitControls(camera, canvas);
  const damping = !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  controls.enableDamping = damping;
  controls.enablePan = false;
  controls.minDistance = 1.5;
  controls.maxDistance = 9;
  controls.update();
  controls.saveState();

  // Shapes and paints shared by every set of points.
  const geometries = {
    other: new THREE.SphereGeometry(RADIUS.other, 12, 8),
    mine: new THREE.SphereGeometry(RADIUS.mine, 20, 14),
    // Four segments make a diamond, turned to face the camera before each frame.
    focus: new THREE.CircleGeometry(RADIUS.focus, 4),
    halo: new THREE.CircleGeometry(RADIUS.focus * 1.35, 4),
    ring: new THREE.RingGeometry(0.1, 0.125, 32),
    cube: new THREE.BoxGeometry(2, 2, 2),
  };
  // Drawn over everything before it, so plain dots never hide it.
  const onTop = (color: string) =>
    new THREE.MeshBasicMaterial({ color, depthTest: false, depthWrite: false });
  const materials = {
    other: new THREE.MeshBasicMaterial({ color: MARKS.other.color }),
    mine: onTop(MARKS.mine.color),
    focus: onTop(MARKS.focus.color),
    halo: onTop("#ffffff"),
    ring: onTop(RING_COLOR),
    cube: new THREE.LineBasicMaterial({ color: "#d1d5db" }),
  };

  const cubeEdges = new THREE.EdgesGeometry(geometries.cube);
  scene.add(new THREE.LineSegments(cubeEdges, materials.cube));
  const ring = new THREE.Mesh(geometries.ring, materials.ring);
  ring.renderOrder = 4;
  ring.visible = false;
  scene.add(ring);
  const dots = new THREE.Group();
  scene.add(dots);
  /** Turned to face the camera before each frame. */
  let facing: THREE.Object3D[] = [ring];

  let points: MapPoint[] = [];
  let positions: THREE.Vector3[] = [];
  let plain: THREE.InstancedMesh | null = null;
  let highlightId: string | undefined;
  /** Where the mouse rests, or the last tap, in pixels from the chart's corner. */
  let pointer: { x: number; y: number } | null = null;
  let hovered: string | undefined;
  let frame = 0;

  // Only dogs with a name can be picked: the others have nothing to show.
  const pick = () => {
    let found: MapPoint | null = null;
    if (pointer) {
      const { clientWidth: width, clientHeight: height } = holder;
      const pixelsPerUnit = height / 2 / Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
      const spot = new THREE.Vector3();
      const named = points.flatMap((point, i) => (point.name ? [{ point, at: positions[i] }] : []));
      const spots = named.map(({ point, at }) => {
        const reach = (RADIUS[point.kind] * pixelsPerUnit) / camera.position.distanceTo(at);
        spot.copy(at).project(camera);
        return {
          x: ((spot.x + 1) / 2) * width,
          y: ((1 - spot.y) / 2) * height,
          reach: Math.max(8, reach),
          rank: MARKS[point.kind].rank,
        };
      });
      found = named[pickNearest(spots, pointer.x, pointer.y)]?.point ?? null;
    }
    if (found?.id === hovered) return;
    hovered = found?.id;
    onHover(found);
  };

  const draw = () => {
    frame = 0;
    // With damping, this moves the camera on and asks for another frame until it is still.
    controls.update();
    for (const object of facing) object.quaternion.copy(camera.quaternion);
    renderer.render(scene, camera);
    pick();
  };
  const invalidate = () => {
    frame ||= requestAnimationFrame(draw);
  };
  controls.addEventListener("change", invalidate);

  const resize = () => {
    const { clientWidth: width, clientHeight: height } = holder;
    if (!width || !height) return;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    // On a tall, narrow chart, widen the view so the sides of the map stay in it.
    const half = Math.tan(THREE.MathUtils.degToRad(FIELD_OF_VIEW / 2));
    camera.fov = 2 * THREE.MathUtils.radToDeg(Math.atan(half / Math.min(1, camera.aspect)));
    camera.updateProjectionMatrix();
    invalidate();
  };
  const observer = new ResizeObserver(resize);
  observer.observe(holder);

  const at = (event: PointerEvent) => {
    const box = canvas.getBoundingClientRect();
    return { x: event.clientX - box.left, y: event.clientY - box.top };
  };
  let pressed: { x: number; y: number } | null = null;
  const onDown = (event: PointerEvent) => {
    pressed = at(event);
  };
  const onMove = (event: PointerEvent) => {
    // No names while dragging, and a finger has no resting place.
    pointer = event.buttons || event.pointerType === "touch" ? null : at(event);
    pick();
  };
  const onUp = (event: PointerEvent) => {
    const now = at(event);
    // A click or a tap, not the end of a drag.
    if (pressed && Math.hypot(now.x - pressed.x, now.y - pressed.y) < 6) pointer = now;
    pressed = null;
    pick();
  };
  const onLeave = (event: PointerEvent) => {
    // A finger "leaves" as soon as it lifts, which must not undo its tap.
    if (event.pointerType === "touch") return;
    pointer = null;
    pick();
  };
  canvas.addEventListener("pointerdown", onDown);
  canvas.addEventListener("pointermove", onMove);
  canvas.addEventListener("pointerup", onUp);
  canvas.addEventListener("pointerleave", onLeave);

  const placeRing = () => {
    const index = highlightId ? points.findIndex((p) => p.id === highlightId) : -1;
    ring.visible = index >= 0;
    if (index >= 0) {
      ring.position.copy(positions[index]);
      ring.scale.setScalar(points[index].kind === "focus" ? 1.5 : 1);
    }
    invalidate();
  };

  return {
    setPoints(next: MapPoint[]) {
      points = next;
      positions = fitPoints(next).map(({ x, y, z }) => new THREE.Vector3(x, y, z));
      plain?.dispose();
      dots.clear();
      facing = [ring];

      const others = positions.filter((_, i) => points[i].kind === "other");
      plain = new THREE.InstancedMesh(geometries.other, materials.other, others.length);
      const matrix = new THREE.Matrix4();
      others.forEach((p, i) => plain!.setMatrixAt(i, matrix.setPosition(p)));
      dots.add(plain);

      const mark = (kind: "mine" | "focus" | "halo", position: THREE.Vector3, order: number) => {
        const mesh = new THREE.Mesh(geometries[kind], materials[kind]);
        mesh.position.copy(position);
        mesh.renderOrder = order;
        dots.add(mesh);
        if (kind !== "mine") facing.push(mesh);
      };
      points.forEach((point, i) => {
        if (point.kind === "mine") mark("mine", positions[i], 1);
        if (point.kind === "focus") {
          mark("halo", positions[i], 2);
          mark("focus", positions[i], 3);
        }
      });
      // The order of the points changes with every request, so look again under the pointer.
      placeRing();
    },
    setHighlight(id: string | undefined) {
      highlightId = id;
      placeRing();
    },
    /** Turns the camera around the map, and moves it nearer or farther. */
    move(across: number, up: number, zoom: number) {
      const spherical = new THREE.Spherical().setFromVector3(camera.position);
      spherical.theta += across;
      spherical.phi += up;
      spherical.makeSafe();
      spherical.radius = THREE.MathUtils.clamp(
        spherical.radius * zoom,
        controls.minDistance,
        controls.maxDistance
      );
      camera.position.setFromSpherical(spherical);
      camera.lookAt(controls.target);
      invalidate();
    },
    reset() {
      // Without damping, one update uses up any turning still to come.
      controls.enableDamping = false;
      controls.update();
      controls.reset();
      controls.enableDamping = damping;
      invalidate();
    },
    dispose() {
      cancelAnimationFrame(frame);
      observer.disconnect();
      canvas.removeEventListener("pointerdown", onDown);
      canvas.removeEventListener("pointermove", onMove);
      canvas.removeEventListener("pointerup", onUp);
      canvas.removeEventListener("pointerleave", onLeave);
      controls.dispose();
      plain?.dispose();
      cubeEdges.dispose();
      Object.values(geometries).forEach((g) => g.dispose());
      Object.values(materials).forEach((m) => m.dispose());
      renderer.dispose();
      // Browsers allow only a few live contexts, so give this one back at once.
      renderer.forceContextLoss();
    },
  };
}

const KEYS: Record<string, [across: number, up: number, zoom: number]> = {
  ArrowLeft: [-TURN, 0, 1],
  ArrowRight: [TURN, 0, 1],
  ArrowUp: [0, -TURN, 1],
  ArrowDown: [0, TURN, 1],
  "+": [0, 0, 1 / ZOOM],
  "=": [0, 0, 1 / ZOOM],
  "-": [0, 0, ZOOM],
};

export function MapScene({
  points,
  onHover,
  highlightId,
  onUnavailable,
}: MapViewProps & {
  /** WebGL cannot be had, or was lost. */
  onUnavailable(): void;
}) {
  const holder = useRef<HTMLDivElement>(null);
  const scene = useRef<Scene | null>(null);
  const hintId = useId();
  const callbacks = useRef({ onHover, onUnavailable });

  useEffect(() => {
    callbacks.current = { onHover, onUnavailable };
  });

  useEffect(() => {
    const element = holder.current!;
    // A new canvas each time: a disposed one cannot be given a context again.
    const canvas = document.createElement("canvas");
    canvas.className = "absolute inset-0 h-full w-full cursor-grab active:cursor-grabbing";
    const gl = canvas.getContext("webgl2", { antialias: true });
    if (!gl) {
      callbacks.current.onUnavailable();
      return;
    }
    element.append(canvas);
    const onLost = () => callbacks.current.onUnavailable();
    canvas.addEventListener("webglcontextlost", onLost);
    const created = createScene(element, gl, canvas, (point) => callbacks.current.onHover(point));
    scene.current = created;
    return () => {
      canvas.removeEventListener("webglcontextlost", onLost);
      created.dispose();
      canvas.remove();
      scene.current = null;
    };
  }, []);

  useEffect(() => scene.current?.setPoints(points), [points]);
  useEffect(() => scene.current?.setHighlight(highlightId), [highlightId]);

  return (
    <>
      <div
        ref={holder}
        tabIndex={0}
        role="application"
        aria-label={mapSummary(points)}
        aria-describedby={hintId}
        onKeyDown={(event) => {
          const move = KEYS[event.key];
          // Leave the browser's own shortcuts, such as zooming the page, alone.
          if (!move || event.metaKey || event.ctrlKey || event.altKey) return;
          event.preventDefault();
          scene.current?.move(...move);
        }}
        className="relative h-80 sm:h-[30rem] rounded-lg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-gray-900"
      />
      <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
        <p id={hintId} className="text-sm text-gray-600">
          Drag to rotate · scroll or pinch to zoom
          <span className="sr-only">. With the keyboard: arrow keys rotate, + and - zoom.</span>
        </p>
        <button type="button" className={BUTTON} onClick={() => scene.current?.reset()}>
          Reset view
        </button>
      </div>
    </>
  );
}
