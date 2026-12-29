import { useEffect, useRef } from 'react';
import * as THREE from 'three';

/**
 * Tasteful Three.js ambient scene.
 * variant="auth"    — hero scene on the sign-in screen.
 * variant="ambient" — lighter scene for the dashboard hero card.
 * Colours come from the company brand variables on the host element, so each
 * company's workspace animates in its own colours.
 * Guardrails: pauses offscreen / when the tab is hidden, honours
 * prefers-reduced-motion (single static frame), caps pixel ratio and
 * particle count on small screens, disposes all GPU resources on unmount.
 */
export default function OrbitalScene({ variant = 'auth' }) {
  const host = useRef(null);

  useEffect(() => {
    const el = host.current;
    if (!el) return undefined;

    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const small = Math.min(window.innerWidth, window.innerHeight) < 640;
    const styles = getComputedStyle(el);
    const primary = new THREE.Color(styles.getPropertyValue('--brand-primary').trim() || '#405c3d');
    const accent = new THREE.Color(styles.getPropertyValue('--brand-accent').trim() || '#c5dda9');
    const ambient = variant === 'ambient';

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(34, 1, 0.1, 100);
    camera.position.set(0, 0.4, ambient ? 13.5 : 12);

    const renderer = new THREE.WebGLRenderer({ alpha: true, antialias: true, powerPreference: 'low-power' });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, small ? 1.5 : 1.75));
    el.appendChild(renderer.domElement);

    const group = new THREE.Group();
    scene.add(group);
    const disposables = [];
    const track = (obj) => { disposables.push(obj); return obj; };

    const core = new THREE.Mesh(
      track(new THREE.IcosahedronGeometry(1.25, 1)),
      track(new THREE.MeshPhysicalMaterial({ color: accent, roughness: 0.28, metalness: 0.08, transparent: true, opacity: ambient ? 0.32 : 0.42, flatShading: true })),
    );
    const shell = new THREE.Mesh(
      track(new THREE.IcosahedronGeometry(1.62, 2)),
      track(new THREE.MeshBasicMaterial({ color: accent, wireframe: true, transparent: true, opacity: ambient ? 0.16 : 0.24 })),
    );
    group.add(core, shell);

    const rings = [];
    const ringCount = ambient ? 3 : 4;
    for (let i = 0; i < ringCount; i += 1) {
      const ring = new THREE.Mesh(
        track(new THREE.TorusGeometry(2.3 + i * 0.34, 0.008, 3, 160)),
        track(new THREE.MeshBasicMaterial({ color: i % 2 ? primary.clone().lerp(accent, 0.55) : accent, transparent: true, opacity: 0.32 - i * 0.045 })),
      );
      ring.rotation.set(0.55 + i * 0.27, 0.2 + i * 0.42, i * 0.36);
      rings.push(ring);
      group.add(ring);
    }

    const satellites = [];
    const satGeo = track(new THREE.SphereGeometry(0.055, 16, 16));
    for (let i = 0; i < (ambient ? 4 : 6); i += 1) {
      const sat = new THREE.Mesh(satGeo, track(new THREE.MeshBasicMaterial({ color: i % 2 ? accent : primary.clone().lerp(new THREE.Color('#ffffff'), 0.35) })));
      satellites.push({ mesh: sat, radius: 2.3 + (i % ringCount) * 0.34, speed: 0.12 + i * 0.035, phase: i * 1.7, tilt: 0.55 + (i % ringCount) * 0.27 });
      group.add(sat);
    }

    // Phase N: orbiting module nodes — small faceted gems on the outer ring,
    // each trailing a faint connector line back to the core.
    const nodes = [];
    const nodeGeo = track(new THREE.IcosahedronGeometry(0.11, 0));
    const lineMat = track(new THREE.LineBasicMaterial({ color: accent, transparent: true, opacity: ambient ? 0.14 : 0.2 }));
    for (let i = 0; i < (ambient ? 7 : 9); i += 1) {
      const node = new THREE.Mesh(nodeGeo, track(new THREE.MeshPhysicalMaterial({
        color: i % 2 ? accent : primary.clone().lerp(new THREE.Color('#ffffff'), 0.45),
        roughness: 0.22, metalness: 0.1, flatShading: true, transparent: true, opacity: 0.92,
      })));
      const lineGeo = track(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3()]));
      const line = new THREE.Line(lineGeo, lineMat);
      nodes.push({ mesh: node, line, radius: 2.9 + (i % 3) * 0.42, speed: 0.05 + (i % 4) * 0.012, phase: i * 0.9, lift: Math.sin(i * 2.1) * 0.85 });
      group.add(node, line);
    }

    const count = small ? 140 : ambient ? 200 : 320;
    const positions = new Float32Array(count * 3);
    for (let i = 0; i < count; i += 1) {
      const r = 2.5 + Math.random() * 2.8;
      const a = Math.random() * Math.PI * 2;
      positions[i * 3] = Math.cos(a) * r;
      positions[i * 3 + 1] = (Math.random() - 0.5) * 4.4;
      positions[i * 3 + 2] = Math.sin(a) * r;
    }
    const pointsGeo = track(new THREE.BufferGeometry());
    pointsGeo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    const dust = new THREE.Points(pointsGeo, track(new THREE.PointsMaterial({ color: accent, size: 0.028, transparent: true, opacity: 0.65, depthWrite: false })));
    group.add(dust);

    scene.add(new THREE.AmbientLight('#ffffff', 1.6));
    const key = new THREE.DirectionalLight('#ffffff', 2.2);
    key.position.set(4, 6, 6);
    scene.add(key);
    const rim = new THREE.PointLight(accent, 12, 30);
    rim.position.set(-5, -3, 4);
    scene.add(rim);

    const pointer = { x: 0, y: 0, tx: 0, ty: 0 };
    const onMove = (e) => {
      const b = el.getBoundingClientRect();
      pointer.tx = (e.clientX - b.left) / Math.max(b.width, 1) - 0.5;
      pointer.ty = (e.clientY - b.top) / Math.max(b.height, 1) - 0.5;
    };
    if (!reduced && !small) el.addEventListener('pointermove', onMove);

    let frame = 0;
    let running = false;
    let visible = true;
    const clock = new THREE.Clock();

    const renderFrame = () => {
      const t = clock.getElapsedTime();
      pointer.x += (pointer.tx - pointer.x) * 0.04;
      pointer.y += (pointer.ty - pointer.y) * 0.04;
      group.rotation.y = t * 0.07 + pointer.x * 0.35;
      group.rotation.x = Math.sin(t * 0.16) * 0.06 + pointer.y * 0.22;
      group.position.y = Math.sin(t * 0.5) * 0.07;
      core.rotation.y = -t * 0.11;
      core.rotation.x = t * 0.05;
      shell.rotation.y = t * 0.045;
      rings.forEach((ring, i) => { ring.rotation.z += 0.0006 * (i + 1); });
      dust.rotation.y = t * 0.016;
      nodes.forEach(({ mesh, line, radius, speed, phase, lift }, i) => {
        const a = phase + t * speed;
        mesh.position.set(Math.cos(a) * radius, lift + Math.sin(t * 0.6 + i) * 0.12, Math.sin(a) * radius * 0.72);
        mesh.rotation.y = t * (0.4 + i * 0.05);
        mesh.rotation.x = t * 0.23;
        const pos = line.geometry.attributes.position;
        pos.setXYZ(1, mesh.position.x, mesh.position.y, mesh.position.z);
        pos.needsUpdate = true;
      });
      satellites.forEach(({ mesh, radius, speed, phase, tilt }) => {
        const a = phase + t * speed;
        mesh.position.set(Math.cos(a) * radius, Math.sin(a) * radius * Math.sin(tilt) * 0.55, Math.sin(a) * radius * Math.cos(tilt));
      });
      renderer.render(scene, camera);
    };

    const loop = () => {
      if (!running) return;
      frame = requestAnimationFrame(loop);
      renderFrame();
    };
    const start = () => { if (!running && visible && !document.hidden && !reduced) { running = true; clock.start(); loop(); } };
    const stop = () => { running = false; cancelAnimationFrame(frame); };

    const resize = () => {
      const w = el.clientWidth || 1;
      const h = el.clientHeight || 1;
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h);
      if (reduced) renderFrame();
    };
    resize();

    const resizeObserver = new ResizeObserver(resize);
    resizeObserver.observe(el);
    const intersection = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      if (visible) start(); else stop();
    }, { threshold: 0.02 });
    intersection.observe(el);
    const onVisibility = () => { if (document.hidden) stop(); else start(); };
    document.addEventListener('visibilitychange', onVisibility);

    if (reduced) renderFrame(); else start();

    return () => {
      stop();
      resizeObserver.disconnect();
      intersection.disconnect();
      document.removeEventListener('visibilitychange', onVisibility);
      el.removeEventListener('pointermove', onMove);
      disposables.forEach((d) => d.dispose && d.dispose());
      renderer.dispose();
      el.replaceChildren();
    };
  }, [variant]);

  return <div className={`orbital orbital-${variant}`} ref={host} aria-hidden="true" />;
}
