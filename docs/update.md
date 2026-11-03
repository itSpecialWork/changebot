# Выкладка обновления

Сервер уже стоит. Этот файл — как выкатить новую версию кода. Установку заново не делать. Машина и первый запуск описаны в [deploy.md](deploy.md) и [after-v1.md](after-v1.md).

Адрес: `ssh deploy@93.185.165.95`, каталог `/home/deploy/changebot`.
На сервере три контейнера одного проекта: `postgres`, `app` (бот обмена), `support` (бот поддержки). Образ один, в нём оба бота.

## Перед выкладкой на ноутбуке

1. Остановить локальные процессы ботов, если они запущены. Это `npm start`, `npm run dev` и `npm run support:dev`. Пока ноутбук держит тот же токен, сервер не получает сообщения Telegram.
2. Закоммитить правку и отправить её в `origin`. Сервер забирает только то, что уже есть в GitHub. Незакоммиченные файлы туда не попадут.
3. `.env` не коммитить и на сервер не копировать. Секреты уже лежат в `/home/deploy/changebot/.env`.

Локальную базу и дамп из `~/changenow-local-dump/` на сервер не заливать.

## На сервере

```bash
cd /home/deploy/changebot
git pull
docker compose -f docker-compose.prod.yml up -d --build
```

`git pull` обновляет файлы. `up -d --build` собирает образ заново и пересоздаёт контейнеры. Второй `git clone` рядом не делать. Второй контейнер обмена не поднимать.

Контейнер `app` при старте сам выполняет `prisma migrate deploy`, затем запускает бота обмена. Для пагинации новой миграции нет: команда просто увидит, что схема уже на месте. Контейнер `support` стартует после того, как обмен ответит на проверку здоровья. Миграции он не запускает.

`docker compose down -v` не выполнять: флаг `-v` удалит том с серверными заявками.

Если менялся только серверный `.env`, код заново не собирать. Пересоздать нужный контейнер:

```bash
docker compose -f docker-compose.prod.yml up -d --force-recreate --no-deps app
```

Для одной поддержки вместо `app` указать `support`. Флаг `CHANGENOW_ENABLED` на сервере остаётся `true`.

## Проверка

```bash
docker compose -f docker-compose.prod.yml ps
docker compose -f docker-compose.prod.yml exec -T app \
  node -e "fetch('http://127.0.0.1:3000/health').then(async (response) => console.log(response.status, await response.text()))"
docker compose -f docker-compose.prod.yml logs --since 5m app support
```

Ожидается:

- `app` и `postgres` в состоянии `healthy`;
- ответ `200` и `"database":"up"`;
- в логе обмена строка `Telegram bot started (long polling)`;
- в логе поддержки строка `Support bot started`.

После этого в Telegram: у обмена «Мои обмены» листается кнопками, если заявок больше десяти. У поддержки кнопка «Дальше» листает список. Боевой обмен ради проверки не создавать.
